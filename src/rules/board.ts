import type { Dice } from './dice.ts';
import { shuffle } from './dice.ts';
import type { BoardTemplate, Balance, Content, Domain, Range, Tier, Zone } from './types.ts';
import { scaledHp } from './economy.ts';

export interface ActiveSnag {
  iid: string;
  defId: string;
  snagPower: Range;
  domain: Domain | 'any';
  remaining: number;
  // Red Herring: hidden from players, and -15 FIX on every fix on the asset, until the next resolution has finished.
  concealed?: boolean;
}

export interface AssetState {
  id: string;
  name: string;
  zone: Zone;
  domain: Domain;
  baseHp: number;
  maxHp: number;
  hp: number;
  gem: boolean;
  restored: boolean;
  probe: boolean;
  lockedIn: Domain[];
  fortify: number;
  snags: ActiveSnag[];
}

// The template whose player range covers the given count.
export function pickTemplate(boards: BoardTemplate[], players: number): BoardTemplate {
  const t = boards.find((x) => players >= x.minPlayers && players <= x.maxPlayers);
  if (!t) throw new Error('no_template');
  return t;
}

const ALL_DOMAINS: Domain[] = ['web', 'routing', 'addressing', 'wireless', 'cloud', 'cabling'];

const pick = <T>(items: readonly T[], dice: Dice): T => items[dice.int(0, items.length - 1)]!;

// A name for (zone, domain) not yet used on this board. If that list is used up, borrow an unused
// name from the same zone; as a last resort number the first name.
function freshName(names: Content['assetNames'], zone: Zone, domain: Domain, used: Set<string>, dice: Dice): string {
  const own = names[zone][domain].filter((n) => !used.has(n));
  if (own.length > 0) return pick(own, dice);
  const other = ALL_DOMAINS.flatMap((d) => names[zone][d]).filter((n) => !used.has(n));
  if (other.length > 0) return pick(other, dice);
  const first = names[zone][domain][0]!;
  let k = 2;
  while (used.has(`${first} ${k}`)) k++;
  return `${first} ${k}`;
}

// Builds the board from a template's slots. The Gem sits in a random slot of `gemZone` (any
// non-edge zone when unset) and gets one of the GM hero's colours; further slots get GM
// colours until at least half of all assets have one; the rest get a random domain of the six.
// One other non-edge slot always gets a GM colour too, so colours alone never pinpoint the Gem
// (spec section 8). `names` is the required Content.assetNames table. `difficulty` is accepted for
// the scaling of Task 11 and not used yet. Throws bad_gem_zone / bad_gm_colours.
export function buildBoard(
  t: BoardTemplate,
  players: number,
  difficulty: Tier,
  gmColours: Domain[],
  gemZone: Zone | undefined,
  b: Balance,
  dice: Dice,
  names: Content['assetNames'],
): AssetState[] {
  const eligible = t.assets.filter((a) => (gemZone ? a.zone === gemZone : a.zone !== 'edge'));
  if (gemZone === 'edge' || eligible.length === 0) throw new Error('bad_gem_zone');
  if (gmColours.length === 0) throw new Error('bad_gm_colours');
  const gemSlot = pick(eligible, dice);
  const domains = new Map<string, Domain>();
  const colourOne = (): Domain => pick(gmColours, dice);
  domains.set(gemSlot.id, colourOne());
  const decoy = pick(t.assets.filter((a) => a.zone !== 'edge' && a.id !== gemSlot.id), dice);
  domains.set(decoy.id, colourOne());
  const need = Math.ceil(t.assets.length / 2);
  let coloured = 2;
  for (const slot of shuffle(t.assets.filter((a) => a.id !== gemSlot.id && a.id !== decoy.id), dice)) {
    if (coloured < need) {
      domains.set(slot.id, colourOne());
      coloured++;
    } else domains.set(slot.id, pick(ALL_DOMAINS, dice));
  }
  const used = new Set<string>();
  return t.assets.map((src) => {
    const hp = scaledHp(src.baseHp, players, difficulty, b);
    const domain = domains.get(src.id)!;
    const name = freshName(names, src.zone, domain, used, dice);
    used.add(name);
    return {
      id: src.id,
      name,
      zone: src.zone,
      domain,
      baseHp: src.baseHp,
      maxHp: hp,
      hp,
      gem: src.id === gemSlot.id,
      restored: false,
      probe: false,
      lockedIn: [],
      fortify: 0,
      snags: [],
    };
  });
}

// Ids of live assets a player can reach: edge, or linked to a restored asset.
// With `hop` (the Hop keyword) a fix also reaches any live asset linked to a reachable one: one link further.
export function reachable(assets: AssetState[], links: [string, string][], opts?: { hop?: boolean }): Set<string> {
  const restored = new Set(assets.filter((a) => a.restored).map((a) => a.id));
  const out = new Set<string>();
  for (const a of assets) {
    if (a.restored) continue;
    if (a.zone === 'edge') out.add(a.id);
  }
  for (const [x, y] of links) {
    if (restored.has(x) && !restored.has(y)) out.add(y);
    if (restored.has(y) && !restored.has(x)) out.add(x);
  }
  if (opts?.hop) {
    const first = new Set(out);
    for (const [x, y] of links) {
      if (first.has(x) && !restored.has(y)) out.add(y);
      if (first.has(y) && !restored.has(x)) out.add(x);
    }
  }
  return out;
}
