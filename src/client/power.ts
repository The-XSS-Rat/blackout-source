// Hero actives ("powers") on the client: whether the button is usable, what it still needs picked, and the words for its events.
// Pure helpers with no DOM, so they are unit tested.
import type { HeroDef, Instant } from '../rules/types.ts';

/** What the player must still pick before the action can be sent: one of their queued fixes, a teammate, or a site. */
export type PowerNeed = 'qid' | 'seat' | 'asset' | null;

export function powerNeed(i: Instant): PowerNeed {
  switch (i.e) {
    case 'boost': return 'qid';
    case 'giveStars': return 'seat';
    case 'fortify': return 'asset';
    default: return null; // drawNow, scry (ordered in a second step), gainStars
  }
}

export interface PowerState { enabled: boolean; need: PowerNeed; label: string; title: string }

/** The hero-power button's state. `queued` is the player's own queued fixes, `mates` the other seats. */
export function powerState(hero: HeroDef | undefined, o: { used: boolean; stars: number; queued: number; mates: number; assets?: number }): PowerState | null {
  if (!hero) return null;
  const { cost, text, instant } = hero.active;
  const need = powerNeed(instant);
  const base = `${hero.name}: ${text}`;
  const label = o.used ? 'Power used' : `Power · ${cost} ★`;
  let why: string | null = null;
  if (o.used) why = 'You have already used your hero power this turn.';
  else if (o.stars < cost) why = `Needs ${cost} ★: you have ${o.stars}.`;
  else if (instant.e === 'boost' && o.queued === 0) why = 'Queue a fix first, then boost it.';
  else if (instant.e === 'giveStars' && o.mates === 0) why = 'There is no teammate to give stars to.';
  else if (instant.e === 'fortify' && o.assets === 0) why = 'Every site is already back online.';
  return { enabled: why === null, need, label, title: why ? `${base} (${why})` : `${base} Costs ${cost} ★, once per turn.` };
}

const instantText = (i: Instant): string => {
  switch (i.e) {
    case 'boost': return `+${i.n} FIX on a queued fix`;
    case 'giveStars': return `${i.n} ★ for a teammate`;
    case 'drawNow': return `drew ${i.n} cards`;
    case 'scry': return `looked at the top ${i.n} cards of the deck`;
    case 'fortify': return `+${i.n} SNAG this round`;
    case 'gainStars': return `gained ${i.n} ★`;
  }
};

/** The feed line for a utility card: what it did, never which cards were drawn or looked at. */
export function utilityNews(who: string, card: string, instant: string | undefined, n: number | undefined, to?: string): string {
  const what = instant === 'drawNow' ? `drew ${n} cards` : instant === 'scry' ? `looked at the top ${n} cards of the deck` : instant === 'giveStars' ? `gave ${n} ★${to ? ` to ${to}` : ''}` : 'played it';
  return `${who} played ${card}: ${what}`;
}

/** The feed line and toast for a hero-power event, or null for any other event. `who` is a callsign (players) or ignored (GM). */
export function powerNews(type: string, who: string, hero: HeroDef | undefined, d: { instant?: string; n?: number; asset?: string; to?: string }): string | null {
  const name = hero?.name ?? 'hero power';
  if (type === 'heroActiveUsed') {
    const i = hero?.active.instant;
    return `${who} used ${name}${i ? `: ${instantText(i)}` : ''}${d.to ? ` (to ${d.to})` : ''}`;
  }
  if (type === 'gmHeroActiveUsed') {
    const i = hero?.active.instant;
    return `The Game Master used ${name}${i ? `: ${instantText(i)}` : ''}${d.asset ? ` on ${d.asset}` : ''}`;
  }
  return null;
}
