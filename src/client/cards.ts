// Cards drawn as game pieces: a coloured frame by domain, a big icon, the cost and two or three stat glyphs.
// The words ("what it does", "what it teaches") sit on the back: tap the i to flip the card.
import { h } from './dom.ts';
import type { Child } from './dom.ts';
import { icon, DOMAIN_ICON, KIND_ICON } from './icons.ts';
import type { IconName } from './icons.ts';
import type { CardDef, Domain, Effect, HeroDef } from '../rules/types.ts';
import { colourOf } from '../rules/types.ts';
import { content } from './content.ts';
import { isHop, keywordChips } from './keywords.ts';

/** Extra FIX a monitoring probe gives. */
const probeFixPower = (): number => content?.balance.probeFixPower ?? 10;

export const DOMAIN_LABEL: Record<string, string> = { web: 'Web', routing: 'Routing', addressing: 'Addressing', wireless: 'Wireless', cloud: 'Cloud', cabling: 'Cabling', any: 'Any' };
/** The four zones, from the outside in. Ids are stable keys; these are the words on screen (docs/THEME.md). */
export const ZONE_LABEL: Record<string, string> = { edge: 'Internet edge', access: 'Access', distribution: 'Distribution', core: 'Core' };
export const TIER_LABEL: Record<string, string> = { beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };
export const KIND_LABEL: Record<string, string> = {
  fix: 'Fix', combo: 'Combo', check: 'Check', utility: 'Utility', resource: 'Resource', snag: 'Snag', counter: 'Setback', repair: 'Relapse', gear: 'Gear', infrastructure: 'Root Cause', rollback: 'Rollback', blindSpot: 'Blind Spot',
};
const TIER_PIPS: Record<string, number> = { beginner: 1, intermediate: 2, advanced: 3 };

export const range = (r: readonly [number, number]): string => r[0] === r[1] ? `${r[0]}` : `${r[0]}–${r[1]}`;

export function effectText(e: Effect): string {
  const where = 'domain' in e && e.domain ? ` ${DOMAIN_LABEL[e.domain]}` : '';
  switch (e.e) {
    case 'fixPower': return `+${e.n} FIX${where}`;
    case 'dmg': return `+${e.n} faults cleared${where}`;
    case 'snagPower': return `+${e.n} SNAG${where}`;
    case 'cost': return `−${e.n} ★${where}`;
    case 'draw': return `+${e.n} draw`;
    case 'income': return `+${e.n} ★/turn`;
    case 'handLimit': return `+${e.n} hand size`;
    case 'duration': return `+${e.n} duration`;
    case 'heal': return `+${e.n} relapse`;
  }
}

/** One stat glyph: an icon and a number, with a plain-words title for hover and screen readers. */
function stat(name: IconName, value: string, title: string, cls = ''): HTMLElement {
  return h('span', { class: `stat ${cls}`, title, 'aria-label': `${title}: ${value}` }, icon(name, { size: 14 }), h('b', null, value));
}

/** The stat glyphs of a card. Hover any glyph for its meaning. */
export function stats(c: CardDef): HTMLElement[] {
  switch (c.kind) {
    case 'fix': case 'combo': return [stat('wrench', range(c.fixPower), 'Fix strength'), stat('check', String(c.dmg), 'Faults cleared when it works'), stat('sparkle', `${c.crit}+`, 'Critical on a bonus roll of')];
    case 'snag': return [stat('warn', range(c.snagPower), 'Snag added'), stat('clock', String(c.duration), 'Lasts this many rounds')];
    case 'counter': return [stat('clock', `−${c.fixMinus}`, 'Fix strength removed from one queued fix')];
    case 'repair': return [stat('undo', `+${c.heal}`, 'Faults that come back')];
    case 'check': return [stat('eye', c.reveals === 'gem' ? 'Gem?' : 'SNAG?', c.reveals === 'gem' ? 'Reveals whether the site holds the Gem' : 'Reveals the site’s snag range')];
    case 'utility': switch (c.instant.e) {
      case 'drawNow': return [stat('layers', `+${c.instant.n}`, `Draw ${c.instant.n} cards now`)];
      case 'scry': return [stat('eye', `Top ${c.instant.n}`, `Look at the top ${c.instant.n} cards of your deck and reorder them`)];
      case 'giveStars': return [stat('star', `${c.instant.n}`, `Give ${c.instant.n} ★ to a teammate for their next turn`, 'gold')];
    }
    // falls through only for an instant a utility card cannot have
    return [];
    case 'resource': return [stat('star', c.side === 'player' ? `+${range(c.gain)}` : `+${c.gain}`, 'Stars added next turn', 'gold')];
    case 'gear': case 'infrastructure': return c.effects.map((e) => h('span', { class: 'stat' }, effectText(e)));
    case 'rollback': return [stat('undo', 'Strip', 'Removes gear, hero, power and probe bonuses from one queued fix')];
    case 'blindSpot': return [stat('eye', 'Blind', 'Finds and removes a probe on one site, and tells you if there was one')];
  }
}

/** A one-line plain sentence for a card's main use: shown in hints and on the back of the card. */
export function verb(c: CardDef): string {
  switch (c.kind) {
    case 'fix': case 'combo': return isHop(c) ? 'Fix a glowing site, even one link further in (Hop)' : 'Fix a glowing site';
    case 'check': return c.reveals === 'gem' ? 'Diagnose a site: is the Gem here?' : 'Diagnose a site: how bad are its snags?';
    case 'utility': return c.instant.e === 'drawNow' ? `Draw ${c.instant.n} cards now` : c.instant.e === 'scry' ? `Look at your top ${c.instant.n} cards and reorder them` : `Give a teammate ${c.instant.n} ★ for their next turn`;
    case 'resource': return 'Invest now, get stars next turn';
    case 'snag': return 'Add a snag to one site';
    case 'counter': return 'Weaken one queued fix';
    case 'repair': return 'Bring faults back on a site, and knock out any probe on it';
    case 'rollback': return 'Strip the bonuses from one queued fix';
    case 'blindSpot': return 'Search one site for a probe and remove it';
    case 'gear': return 'Equip it: its bonus works for every turn while it stays in a slot';
    case 'infrastructure': return 'Add it as a root cause: its bonus works for every turn while it stays in a slot';
    default: return '';
  }
}

/** Hover text for an equipped chip: the card's effects, then its plain-words description. */
export function gearTitle(c: CardDef): string {
  const fx = 'effects' in c ? c.effects.map(effectText).join(', ') : '';
  return `${c.name} (${c.rarity})${fx ? `: ${fx}` : ''}. ${c.does}`;
}

/** Keyword badges under the card name; hover (or the card's back) explains each one. Null when the card has none. */
export function keywordBadges(def: CardDef): HTMLElement | null {
  const chips = keywordChips(def, probeFixPower());
  if (chips.length === 0) return null;
  return h('div', { class: 'card-kws' }, chips.map((k) => h('span', {
    class: `kw kw-${k.k}`, testid: `kw-${k.k}`, title: `${k.label}: ${k.text}`, 'aria-label': `${k.label}: ${k.text}`, tabindex: 0,
  }, icon('bolt', { size: 10 }), k.label)));
}

export interface CardOpts {
  testid?: string; selected?: boolean; small?: boolean; cost?: number; dim?: boolean;
  onClick?: () => void; extra?: Child; corner?: Child; badge?: Child; marked?: boolean;
}

export function cardFace(def: CardDef | undefined, o: CardOpts = {}): HTMLElement {
  if (!def) return h('div', { class: 'card unknown', testid: o.testid ?? 'card' }, '?');
  const col = colourOf(def) ?? (('domain' in def && def.domain === 'any') ? 'any' : 'none');
  const cost = o.cost ?? def.cost;
  const back = h('div', { class: 'card-back' },
    h('p', { class: 'back-verb' }, verb(def)),
    h('p', null, def.does),
    h('p', { class: 'back-teach' }, icon('sparkle', { size: 12 }), ' ', def.teaches),
    keywordChips(def, probeFixPower()).map((k) => h('p', { class: 'back-kw' }, h('b', null, k.label), ' ', k.text)),
    h('span', { class: 'ref' }, def.ref));
  const el = h('div', {
    class: `card k-${def.kind} c-${col} ${o.selected ? 'sel' : ''} ${o.small ? 'small' : ''} ${o.dim ? 'dim' : ''} ${o.marked ? 'marked' : ''}`,
    testid: o.testid ?? 'card', 'data-card': def.id, tabindex: o.onClick ? 0 : undefined, role: o.onClick ? 'button' : undefined,
    'aria-pressed': o.onClick ? String(!!o.selected) : undefined, 'aria-label': `${def.name}, ${KIND_LABEL[def.kind]}, costs ${cost} stars`,
  },
  h('div', { class: 'card-top' },
    h('span', { class: 'kind', title: KIND_LABEL[def.kind] }, icon(KIND_ICON[def.kind] ?? 'layers', { size: 14 }), o.small ? null : h('span', null, KIND_LABEL[def.kind])),
    h('span', { class: 'pips', title: TIER_LABEL[def.tier] }, Array.from({ length: TIER_PIPS[def.tier] ?? 1 }, () => h('i'))),
    h('span', { class: 'cost', title: 'Cost in stars' }, String(cost), icon('star', { size: 12 }))),
  h('div', { class: 'card-art' }, h('span', { class: 'orb' }, icon(DOMAIN_ICON[col] ?? KIND_ICON[def.kind] ?? 'layers', { size: o.small ? 22 : 34 }))),
  h('div', { class: 'card-name' }, def.name),
  keywordBadges(def),
  h('div', { class: 'card-stats' }, stats(def)),
  o.small ? null : back,
  o.small ? null : h('button', { type: 'button', class: 'card-flip', title: 'What does this card do?', 'aria-label': `About ${def.name}`, onclick: (e: Event) => {
    e.stopPropagation(); el.classList.toggle('flipped');
  } }, icon('info', { size: 14 })),
  o.corner ?? null, o.badge ?? null, o.extra ?? null);
  if (o.onClick) {
    el.addEventListener('click', o.onClick);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); o.onClick!(); } });
  }
  return el;
}

export function domainChip(d: string | null): HTMLElement {
  const key = d ?? 'any';
  return h('span', { class: `dchip c-${key}`, title: DOMAIN_LABEL[key] ?? key }, icon(DOMAIN_ICON[key] ?? 'layers', { size: 13 }), DOMAIN_LABEL[key] ?? key);
}

export function heroCard(hero: HeroDef | undefined, passive?: string): HTMLElement {
  if (!hero) return h('div', { class: 'hero-card' }, 'Unknown hero');
  return h('div', { class: `hero-card c-${hero.colours[0]}`, testid: `hero-${hero.id}` },
    h('div', { class: 'hero-avatar' }, hero.colours.map((c: Domain) => h('span', { class: `orb c-${c}` }, icon(DOMAIN_ICON[c] ?? 'layers', { size: 20 })))),
    h('div', { class: 'hero-body' },
      h('div', { class: 'hero-name' }, hero.name),
      h('div', { class: 'hero-chips' }, hero.colours.map((c: Domain) => domainChip(c))),
      h('div', { class: 'hero-passive' }, icon('bolt', { size: 13 }), passive ?? hero.passive.map(effectText).join(', ')),
      h('div', { class: 'hero-does' }, hero.does)));
}
