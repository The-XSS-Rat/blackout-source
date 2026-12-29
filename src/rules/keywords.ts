// Keywords (spec 21.6). Their ids are stored in games and content;
// the names players read are in keywordText below, and docs/THEME.md maps one to the other.
// Printed on the card, so the GM sees them on a queued fix; whether one fired is players-only information.
import type { CardDef, Keyword } from './types.ts';

export const RECLAIM_STARS = 2; // stars a Reclaim hit pays out next turn
export const RED_HERRING_FIX = 15; // FIX a Red Herring snag takes off every fix on its asset in the next resolution

export type KeywordName = Keyword['k'];

export const keywordsOf = (def: CardDef): Keyword[] => def.keywords ?? [];

export const hasKeyword = (def: CardDef, k: KeywordName): boolean => keywordsOf(def).some((x) => x.k === k);

// The damage a Chain keyword adds (0 without it).
export function chainDamage(def: CardDef): number {
  const kw = keywordsOf(def).find((x) => x.k === 'chain');
  return kw && kw.k === 'chain' ? kw.n : 0;
}

// The snags left after a Bypass ignores the strongest one (highest top SNAG; ties: the first placed).
// With no snags there is nothing to ignore. `ignored` says whether anything was dropped.
export function withoutStrongest<T extends { snagPower: readonly [number, number] }>(snags: T[]): { rest: T[]; ignored: boolean } {
  if (snags.length === 0) return { rest: snags, ignored: false };
  let best = 0;
  for (let i = 1; i < snags.length; i++) if (snags[i]!.snagPower[1] > snags[best]!.snagPower[1]) best = i;
  return { rest: snags.filter((_, i) => i !== best), ignored: true };
}

// Name and one plain sentence for each keyword (the client tooltips and the AI move list share them).
export function keywordText(kw: Keyword, probeFixPower = 10): { name: string; text: string } {
  switch (kw.k) {
    case 'probe': return { name: 'Probe', text: `A fix that works but does not finish the site leaves a monitoring probe: your later fixes there get +${probeFixPower} FIX until the Game Master blinds it.` };
    case 'chain': return { name: `Chain +${kw.n}`, text: `Clears ${kw.n} more faults if an earlier fix of the same domain already worked on the same site this round. Good repairs build on each other.` };
    case 'hop': return { name: 'Hop', text: 'Can fix a site one link beyond what you can reach now. A route only needs a next hop to get one network further.' };
    case 'reclaim': return { name: 'Reclaim', text: `When it works you free up bandwidth worth ${RECLAIM_STARS} stars next turn. Removing wasted traffic is often the cheapest upgrade.` };
    case 'bypass': return { name: 'Bypass', text: 'Ignores the worst snag on the site. When one path is stuck, sending traffic another way avoids the problem entirely.' };
    case 'lockIn': return { name: 'Lock-in', text: 'Vendor lock-in: fixes of this snag\'s domain lose their good-match bonus on this site for good.' };
    case 'freeze': return { name: 'Freeze', text: 'A change freeze: one queued fix on this site is cancelled. The player gets no refund.' };
    case 'redHerring': return { name: 'Red Herring', text: `A misleading symptom: every fix on this site loses ${RED_HERRING_FIX} FIX in the next round, and players do not see what it is until then.` };
    case 'lasting': return { name: 'Lasting', text: 'Hangs around longer than a normal snag.' };
  }
}
