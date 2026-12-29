// Keywords on the client (spec 21.6): the badges and tooltips on cards, the words for what fired in a result, the probe news,
// and the odds adjustments a Bypass or a probe make. Pure helpers with no DOM, so they are unit tested.
import { RED_HERRING_FIX, hasKeyword, keywordText, keywordsOf, withoutStrongest } from '../rules/keywords.ts';
import type { Mod } from '../rules/state.ts';
import type { FixDef, CardDef, Domain, Range } from '../rules/types.ts';

export interface KeywordChip { k: string; label: string; text: string }

/** One chip per keyword printed on the card: a short name and one plain, educational sentence for the tooltip and the card back. */
export function keywordChips(def: CardDef, probeFixPower = 10): KeywordChip[] {
  return keywordsOf(def).map((kw) => { const t = keywordText(kw, probeFixPower); return { k: kw.k, label: t.name, text: t.text }; });
}

const FIRED_LABEL: Record<string, { label: string; text: string }> = {
  probe: { label: 'PROBE', text: 'Probe: a monitoring probe now sits on this site, so your next fixes there get extra FIX.' },
  chain: { label: 'CHAIN', text: 'Chain: an earlier fix of the same domain had already worked on this site, so this one cleared extra faults.' },
  reclaim: { label: 'RECLAIM +2 ★', text: 'Reclaim: the fix freed bandwidth, worth 2 stars at the start of your next turn.' },
  bypass: { label: 'BYPASS', text: 'Bypass: the worst snag on the site was routed around.' },
};

/** Tags for a result row: which keywords fired, plus the probe's FIX when one helped this fix. Players only (the GM never gets these). */
export function firedTags(fired: unknown, mods: unknown, rolledBack?: unknown): KeywordChip[] {
  const out: KeywordChip[] = [];
  const m = Array.isArray(mods) ? (mods as Array<Partial<Mod>>) : [];
  if (rolledBack === true) out.push({ k: 'rollback', label: 'ROLLED BACK', text: 'The Game Master rolled this fix back to basics: its gear, hero, power and probe bonuses were stripped. Printed keywords still worked.' });
  const decoy = m.find((x) => x.src === 'redHerring');
  if (decoy) out.push({ k: 'redHerring', label: `RED HERRING ${decoy.fixPower ?? 0} FIX`, text: 'A misleading symptom on this site sent the fix the wrong way. Red herrings cost time because they look like the real cause.' });
  const foot = m.find((x) => x.src === 'probe');
  if (foot) out.push({ k: 'probe', label: `PROBE +${foot.fixPower ?? 0} FIX`, text: 'A probe placed earlier on this site showed where the fault was, so the fix was more likely to work.' });
  if (Array.isArray(fired)) for (const k of fired) { const f = typeof k === 'string' ? FIRED_LABEL[k] : undefined; if (f) out.push({ k: String(k), ...f }); }
  return out;
}

/** The feed line and toast for a probe being placed. */
export const probeNews = (who: string, asset: string, fixPower: number): string =>
  `${who} placed a probe on ${asset}: fixes there get +${fixPower} FIX until it goes blind`;

/** Does a hop card reach one link further? (also drives the hint on the card). */
export const isHop = (def: CardDef | undefined): boolean => def !== undefined && hasKeyword(def, 'hop');

/** What a fix card faces on a target for the odds chip: a probe adds FIX, a Bypass ignores the strongest snag. */
export function oddsSetup(
  card: FixDef, asset: { probe?: boolean; snags: Array<{ snagPower: Range; domain: Domain | 'any' }> }, probeFixPower: number,
): { mods: Mod[]; snags: Array<{ snagPower: Range; domain: Domain | 'any' }> } {
  const mods: Mod[] = asset.probe ? [{ src: 'probe', fixPower: probeFixPower }] : [];
  const snags = hasKeyword(card, 'bypass') ? withoutStrongest(asset.snags).rest : asset.snags;
  return { mods, snags };
}

/** What a GM tool did, in plain words, for the feed and the toast. `who` names the fix's card when known; players never see a Blind Spot's result. */
export function gmToolNews(type: string, d: { target?: string; found?: boolean; card?: string }, names: { asset: string; card: string }): string | null {
  switch (type) {
    case 'fixRolledBack': return `The GM rolled back ${names.card || 'a fix'}: gear, hero, power and probe bonuses stripped`;
    case 'fixFrozen': return `A change freeze stopped ${names.card || 'a fix'} on ${names.asset}: cancelled, no stars back`;
    case 'blindSpotUsed': return d.found === undefined ? `The GM looked for a probe on ${names.asset}` : d.found ? `Blind spot on ${names.asset}: a probe was found and removed` : `Blind spot on ${names.asset}: no probe there`;
    case 'redHerringRevealed': return `The red herring on ${names.asset} was ${names.card}: fixes there lost ${RED_HERRING_FIX} FIX`;
    default: return null;
  }
}
