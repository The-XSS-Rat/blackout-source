// The legal-looking moves a seat or the GM could make now, each with a short plain description, built from that
// role's own viewFor() only. An AI player (src/server/claude.ts) chooses from this list by id, so it never sees hidden
// information and never invents an action. The engine still has the last word: a refused move is skipped.
import type { Action } from './actions.ts';
import { reachable } from './board.ts';
import { previewFix } from './combat.ts';
import { keywordText, keywordsOf } from './keywords.ts';
import { costFor, nextTurnStars, passivesOf, seatPassives } from './effects.ts';
import type { CardInstance, GameState, Mod } from './state.ts';
import type { FixDef, CardDef, Content, Recipe } from './types.ts';
import { viewFor } from './views.ts';
import type { GameView } from './views.ts';

export interface Move { id: string; text: string; action: Action }

type ViewAsset = GameView['assets'][number];

const range = (r: readonly [number, number]): string => (r[0] === r[1] ? `${r[0]}` : `${r[0]}-${r[1]}`);

// What a player can reach; the Hop keyword (hop) reaches one link further.
function reachableIds(assets: ViewAsset[], links: [string, string][], hop = false): Set<string> {
  return reachable(assets as never, links, { hop });
}

function recipeParts(hand: CardInstance[], recipe: Recipe): string[] | null {
  const used = new Set<string>();
  for (const part of recipe.parts) {
    const c = hand.find((x) => x.defId === part && !used.has(x.iid));
    if (!c) return null;
    used.add(c.iid);
  }
  return [...used];
}

// The words for the stable ids (docs/THEME.md); the client has its own labels in cards.ts.
const ZONE_NAME: Record<string, string> = { edge: 'internet edge', access: 'access', distribution: 'distribution', core: 'core' };
const DOMAIN_NAME: Record<string, string> = { web: 'web', routing: 'routing', addressing: 'addressing', wireless: 'wireless', cloud: 'cloud', cabling: 'cabling', any: 'any domain' };

const assetLine = (a: ViewAsset): string => `${a.name} (${ZONE_NAME[a.zone]}, ${DOMAIN_NAME[a.domain]}, ${a.hp}/${a.maxHp} faults left${a.snags.length ? `, ${a.snags.length} snag${a.snags.length > 1 ? 's' : ''}` : ''})`;

/** Moves for a player seat whose turn has begun. Empty when it is not that seat's turn. */
export function playerMoves(s: GameState, seat: number, content: Content): Move[] {
  const v = viewFor(s, { kind: 'player', seat });
  if (v.turnSeat !== seat || !v.me?.began) return [];
  const me = v.seats.find((x) => x.seat === seat)!;
  const hand = me.hand ?? [];
  const pass = seatPassives(s, seat, content); // the seat's own hero and gear: its own information
  const gmPass = passivesOf(content.heroes.get(v.gm.hero)?.passive ?? []);
  const reach = reachableIds(v.assets, v.links);
  const reachHop = reachableIds(v.assets, v.links, true);
  const live = v.assets.filter((a) => !a.restored);
  const out: Move[] = [];
  let n = 0;
  const add = (text: string, action: Action): void => { out.push({ id: `m${++n}`, text, action }); };
  const def = (c: CardInstance): CardDef | undefined => content.cards.get(c.defId);

  for (const r of content.recipes) {
    if (r.side !== 'player') continue;
    const parts = recipeParts(hand, r);
    if (parts) add(`Combine ${r.parts.map((p) => content.cards.get(p)?.name ?? p).join(' + ')} into ${content.cards.get(r.result)?.name ?? r.result} (free, new card next)`, { t: 'combine', recipe: r.id, parts });
  }
  for (const c of hand) {
    const d = def(c);
    if (!d || d.side !== 'player') continue;
    const cost = costFor(d, pass);
    if (d.kind === 'fix' || d.kind === 'combo') {
      const a = d as FixDef;
      const mods: Mod[] = [];
      if (pass.fixPower(a.domain) !== 0 || pass.dmg(a.domain) !== 0) mods.push({ src: 'hero', fixPower: pass.fixPower(a.domain), dmg: pass.dmg(a.domain) });
      const kws = keywordsOf(a).map((k) => keywordText(k, content.balance.probeFixPower).name).join(', ');
      const reachCard = keywordsOf(a).some((k) => k.k === 'hop') ? reachHop : reach;
      for (const t of live) {
        if (!reachCard.has(t.id)) continue;
        const pv = previewFix({ card: a, assetDomain: t.domain, snags: t.snags.map((x) => ({ snagPower: x.snagPower, domain: x.domain })), mods, snagBonus: gmPass.snagPower(t.domain), lockedIn: t.lockedIn.includes(a.domain), balance: content.balance });
        const gem = (t.check?.gem === true ? ', KNOWN GEM' : '') + (t.probe ? `, your probe there (+${content.balance.probeFixPower} FIX)` : '');
        add(`Fix ${assetLine(t)}${gem} with ${a.name} [${DOMAIN_NAME[a.domain]}] for ${cost} stars: ${Math.round((pv.hit[0] + pv.hit[1]) / 2)}% to work, clears ${range(pv.damage)} faults${kws ? ` (${kws})` : ''}`, { t: 'queueFix', iid: c.iid, target: t.id });
      }
    } else if (d.kind === 'check') {
      for (const t of live) {
        if (d.reveals === 'gem' ? t.check?.gem !== undefined || t.zone === 'edge' : t.check?.snagPower !== undefined) continue;
        add(`Diagnose ${assetLine(t)} with ${d.name} for ${cost} stars: reveals ${d.reveals === 'gem' ? 'whether the Gem is there' : 'how bad its snags are'}`, { t: 'check', iid: c.iid, target: t.id });
      }
    } else if (d.kind === 'utility') {
      const i = d.instant;
      if (i.e === 'giveStars') {
        for (const o of v.seats.filter((x) => x.seat !== seat)) add(`Play ${d.name} for ${cost} stars: give seat ${o.seat} ${i.n} stars`, { t: 'utility', iid: c.iid, seat: o.seat });
      } else if (i.e === 'drawNow') {
        add(`Play ${d.name} for ${cost} stars: draw ${i.n} cards now`, { t: 'utility', iid: c.iid });
      } else if (i.e === 'scry') {
        add(`Play ${d.name} for ${cost} stars: look at your top ${i.n} cards, then put them back in the order you choose`, { t: 'utility', iid: c.iid });
      }
    } else if (d.kind === 'resource') {
      add(`Invest ${d.name} for ${cost} stars: +${range(d.gain)} stars next turn`, { t: 'resource', iid: c.iid });
    }
  }
  const active = content.heroes.get(me.hero ?? '')?.active;
  if (v.me.scry && v.me.scry.length > 0) {
    const kindRank = (c: CardInstance): number => { const k = def(c)?.kind; return k === 'fix' || k === 'combo' ? 0 : k === 'check' ? 1 : k === 'resource' ? 2 : 3; };
    const order = [...v.me.scry].sort((x, y) => kindRank(x) - kindRank(y)).map((c) => c.iid);
    add(`Put your top ${order.length} cards back with the fixes first (free, it finishes your Scry)`, { t: 'heroActive', order });
  } else if (active && v.me.activeUsed === false && (me.stars ?? 0) >= active.cost) {
    const i = active.instant;
    const head = `Use your hero's power for ${active.cost} stars`;
    if (i.e === 'boost') {
      for (const q of v.queue.filter((x) => x.seat === seat)) add(`${head}: +${i.n} FIX on your queued ${content.cards.get(q.card.defId)?.name ?? 'fix'} on ${v.assets.find((a) => a.id === q.target)?.name ?? q.target}`, { t: 'heroActive', qid: q.qid });
    } else if (i.e === 'giveStars') {
      for (const o of v.seats.filter((x) => x.seat !== seat)) add(`${head}: give seat ${o.seat} ${i.n} stars`, { t: 'heroActive', seat: o.seat });
    } else if (i.e === 'drawNow') {
      add(`${head}: draw ${i.n} cards now`, { t: 'heroActive' });
    } else if (i.e === 'scry') {
      add(`${head}: look at your top ${i.n} cards, then put them back in the order you choose`, { t: 'heroActive' });
    }
  }
  return out;
}

/** Moves for the GM on its turn. Empty when it is not the GM's turn. */
export function gmMoves(s: GameState, content: Content): Move[] {
  const v = viewFor(s, { kind: 'gm' });
  if (v.phase !== 'gm_turn') return [];
  const hand = v.gmHand ?? [];
  const pass = passivesOf(content.heroes.get(v.gm.hero)?.passive ?? []);
  const live = v.assets.filter((a) => !a.restored);
  const byId = new Map(v.assets.map((a) => [a.id, a] as const));
  const out: Move[] = [];
  let n = 0;
  const add = (text: string, action: Action): void => { out.push({ id: `m${++n}`, text, action }); };

  for (const r of content.recipes) {
    if (r.side !== 'gm') continue;
    const parts = recipeParts(hand, r);
    if (parts) add(`Combine ${r.parts.map((p) => content.cards.get(p)?.name ?? p).join(' + ')} into ${content.cards.get(r.result)?.name ?? r.result} (free, new card next)`, { t: 'gmCombine', recipe: r.id, parts });
  }
  for (const c of hand) {
    const d = content.cards.get(c.defId);
    if (!d || d.side !== 'gm') continue;
    const cost = costFor(d, pass);
    if (d.kind === 'snag') {
      for (const t of live) {
        const incoming = v.queue.filter((q) => q.target === t.id).length;
        const kws = keywordsOf(d).map((k) => keywordText(k).name).join(', ');
        add(`Add a snag to ${assetLine(t)}${t.gem ? ', THE GEM' : ''}${incoming ? `, ${incoming} fix${incoming > 1 ? 'es' : ''} queued` : ''} with ${d.name} [${DOMAIN_NAME[d.domain]}] for ${cost} stars: SNAG ${range(d.snagPower)} for ${d.duration} round${d.duration > 1 ? 's' : ''}${kws ? ` (${kws})` : ''}`, { t: 'gmSnag', iid: c.iid, target: t.id });
      }
    } else if (d.kind === 'counter') {
      for (const q of v.queue) {
        const a = content.cards.get(q.card.defId);
        const t = byId.get(q.target);
        add(`Set back the queued ${a?.name ?? 'fix'} on ${t?.name ?? q.target} with ${d.name} for ${cost} stars: its FIX -${d.fixMinus}`, { t: 'gmCounter', iid: c.iid, qid: q.qid });
      }
    } else if (d.kind === 'repair') {
      for (const t of live) {
        // With no fault cleared yet a relapse still knocks out a probe the GM cannot see: only worth it when nothing else is being fixed.
        add(`Relapse on ${assetLine(t)}${t.gem ? ', THE GEM' : ''} with ${d.name} for ${cost} stars: +${d.heal} faults${t.hp >= t.maxHp ? ' (nothing fixed there yet, but it also clears any probe)' : ' and clears any probe'}`, { t: 'gmRepair', iid: c.iid, target: t.id });
      }
    } else if (d.kind === 'rollback') {
      for (const q of v.queue) {
        if (q.rolledBack) continue;
        const a = content.cards.get(q.card.defId);
        const t = byId.get(q.target);
        add(`Roll back the queued ${a?.name ?? 'fix'} on ${t?.name ?? q.target} with ${d.name} for ${cost} stars: it loses any gear, hero, power and probe bonuses`, { t: 'gmRollback', iid: c.iid, qid: q.qid });
      }
    } else if (d.kind === 'blindSpot') {
      for (const t of live) add(`Blind ${assetLine(t)}${t.gem ? ', THE GEM' : ''} with ${d.name} for ${cost} stars: removes a player probe and tells you if one was there`, { t: 'gmBlindSpot', iid: c.iid, target: t.id });
    } else if (d.kind === 'resource') {
      add(`Invest ${d.name} for ${cost} stars: +${d.gain} stars next turn`, { t: 'gmResource', iid: c.iid });
    }
  }
  const active = content.heroes.get(v.gm.hero)?.active;
  if (active && v.gmActiveUsed === false && (v.gmStars ?? 0) >= active.cost) {
    const i = active.instant;
    const head = `Use your hero's power for ${active.cost} stars`;
    if (i.e === 'fortify') {
      for (const t of live) add(`${head}: +${i.n} SNAG on ${assetLine(t)}${t.gem ? ', THE GEM' : ''} for this round's fixes only`, { t: 'gmHeroActive', asset: t.id });
    } else if (i.e === 'gainStars') {
      add(`${head}: gain ${i.n} stars now`, { t: 'gmHeroActive' });
    } else if (i.e === 'drawNow') {
      add(`${head}: draw ${i.n} cards now`, { t: 'gmHeroActive' });
    }
  }
  return out;
}

/** A compact picture of the table for one role, from its own view: what an AI player reads before it chooses. */
export function describeTable(s: GameState, who: { kind: 'player'; seat: number } | { kind: 'gm' }, content: Content): string {
  const v = viewFor(s, who);
  const lines: string[] = [];
  lines.push(`Round ${v.rotation} of ${v.roundCap}. Difficulty: ${v.difficulty}.`);
  if (who.kind === 'player') {
    const me = v.seats.find((x) => x.seat === who.seat);
    lines.push(`You are a player (field engineer), hero ${content.heroes.get(me?.hero ?? '')?.name ?? me?.hero}. Stars to spend: ${me?.stars ?? 0} (unspent stars are lost; the next turn starts with ${nextTurnStars(v, content)}). Hand limit: ${content.balance.handLimit}, hand: ${me?.hand?.length ?? 0} cards.`);
    const gem = v.assets.find((a) => a.check?.gem === true);
    lines.push(gem ? `A check found the Gem on ${gem.name}.` : 'Nobody has found the Gem yet.');
  } else {
    lines.push(`You are the Game Master (running the outage), hero ${content.heroes.get(v.gm.hero)?.name ?? v.gm.hero}. Stars to spend: ${v.gmStars ?? 0}. Hand limit: ${content.balance.gmHandLimit}, hand: ${v.gmHand?.length ?? 0} cards.`);
    lines.push(`Queued fixes this round (who sent them is hidden): ${v.queue.length}.`);
  }
  const reach = reachableIds(v.assets, v.links);
  lines.push('Network (the internet edge is the outside, the core is deepest; a site is reachable once a linked site is back online):');
  for (const a of v.assets) {
    const tags = [a.restored ? 'ONLINE' : reach.has(a.id) ? 'reachable' : 'out of reach'];
    if (a.gem) tags.push('THE GEM');
    if (a.check?.gem === true) tags.push('Gem found here');
    if (a.check?.gem === false) tags.push('no Gem here');
    lines.push(`- ${assetLine(a)}: ${tags.join(', ')}`);
  }
  return lines.join('\n');
}
