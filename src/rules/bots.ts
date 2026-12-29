// Bots: the balance simulator's players and GM, also the server's computer players and auto Game Master. Each bot decides from the viewFor() of its own role only,
// so the simulator also proves the views carry enough to play. Bots plan a batch of actions
// that only uses card ids visible now; a batch that creates a new card (combine) or opens
// the turn (beginTurn) ends there and the caller asks again with the new state.
import type { Action } from './actions.ts';
import { GEAR_SLOTS } from './actions.ts';
import { reachable } from './board.ts';
import { chainDamage, hasKeyword } from './keywords.ts';
import { sumMods } from './effects.ts';
import { effectiveSnagRange, previewFix } from './combat.ts';
import type { SnagOnAsset } from './combat.ts';
import type { Dice } from './dice.ts';
import type { CardInstance, GameState, Mod } from './state.ts';
import { viewFor } from './views.ts';
import type { GameView } from './views.ts';
import type { FixDef, Balance, CardDef, Content, Domain, Recipe, Tier, Zone } from './types.ts';
import { colourOf } from './types.ts';

const DEPTH: Record<Zone, number> = { edge: 0, access: 1, distribution: 2, core: 3 };
const QUIZ_PERCENT: Record<Tier, number> = { beginner: 75, intermediate: 65, advanced: 55 };

// How well a bot plays. 'normal' is the simulator's bot (the balance reference) and must not change.
// easy: answers fewer quizzes and spends only part of its stars; hard: answers more quizzes.
export type BotSkill = 'easy' | 'normal' | 'hard';
const SKILL_QUIZ_DELTA: Record<BotSkill, number> = { easy: -30, normal: 0, hard: 20 };
const SKILL_SPEND: Record<BotSkill, number> = { easy: 0.6, normal: 1, hard: 1 };

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

type ViewAsset = GameView['assets'][number];

// Expected damage of one fix against an asset's visible snags (hit chance and crit averaged).
function expectedDamage(card: FixDef, domain: Domain, snags: SnagOnAsset[], mods: Mod[], b: Balance, lockedIn: Domain[] = []): number {
  const attBonus = sumMods(mods).fixPower;
  const aMid = (Math.max(0, card.fixPower[0] + attBonus) + Math.max(0, card.fixPower[1] + attBonus)) / 2;
  const [dLo, dHi] = effectiveSnagRange(snags, card.domain, b);
  const diff = aMid - (dLo + dHi) / 2;
  const plain = clamp(diff, b.hitMin, b.hitMax) / 100;
  const crit = clamp(diff + b.critHitBonus, b.hitMin, b.hitMax) / 100;
  const critChance = clamp((10 - card.crit) / 10, 0, 1);
  const dmg = previewFix({ card, assetDomain: domain, snags, mods, lockedIn: lockedIn.includes(card.domain), balance: b }).damage;
  return (1 - critChance) * plain * dmg[0] + critChance * crit * dmg[1];
}

// What a player can reach (the Hop keyword reaches one link further). Works on the view's assets, which carry the fields it reads.
function reachableIds(assets: ViewAsset[], links: [string, string][], hop = false): Set<string> {
  return reachable(assets as never, links, { hop });
}

// The priciest gear or infrastructure card in the hand that its hero may use and the budget covers, when a slot is free.
function slotPick(hand: CardInstance[], used: number, stars: number, colours: Domain[], content: Content, kind: 'gear' | 'infrastructure'): CardInstance | null {
  if (used >= GEAR_SLOTS) return null;
  let best: CardInstance | null = null;
  let bestCost = -1;
  for (const c of hand) {
    const d = content.cards.get(c.defId);
    if (!d || d.kind !== kind || d.cost > stars) continue;
    const col = colourOf(d);
    if (col !== null && !colours.includes(col)) continue;
    if (d.cost > bestCost) { best = c; bestCost = d.cost; }
  }
  return best;
}

// Parts (by iid) for a recipe if the hand holds them all, else null.
function recipeParts(hand: CardInstance[], recipe: Recipe): string[] | null {
  const used = new Set<string>();
  for (const part of recipe.parts) {
    const c = hand.find((x) => x.defId === part && !used.has(x.iid));
    if (!c) return null;
    used.add(c.iid);
  }
  return [...used];
}

function partIds(recipes: Recipe[], side: 'player' | 'gm'): Set<string> {
  return new Set(recipes.filter((r) => r.side === side).flatMap((r) => r.parts));
}

// Keep the highest-scoring cards; returns the iids to release so that `keep` cards remain.
function releaseDown(hand: CardInstance[], keep: number, score: (c: CardInstance) => number): string[] {
  if (hand.length <= keep) return [];
  return [...hand].sort((a, b) => score(a) - score(b)).slice(0, hand.length - keep).map((c) => c.iid);
}

// ---------------------------------------------------------------- player bot

export function playerBot(s: GameState, seat: number, content: Content, dice: Dice, skill: BotSkill = 'normal'): Action[] {
  const v = viewFor(s, { kind: 'player', seat });
  if (v.turnSeat !== seat) return [];
  if (!v.me?.began) return [{ t: 'beginTurn', quizCorrect: dice.int(1, 100) <= clamp(QUIZ_PERCENT[v.difficulty] + SKILL_QUIZ_DELTA[skill], 5, 98) }];

  const b = content.balance;
  const me = v.seats.find((x) => x.seat === seat)!;
  const hand = me.hand ?? [];
  const total = me.stars ?? 0;
  let stars = skill === 'normal' ? total : Math.floor(total * SKILL_SPEND[skill]);

  // Combine first: the result is a new card, so the batch stops there.
  for (const recipe of content.recipes) {
    if (recipe.side !== 'player') continue;
    const parts = recipeParts(hand, recipe);
    if (parts) return [{ t: 'combine', recipe: recipe.id, parts }];
  }

  const defOf = (c: CardInstance): CardDef => content.cards.get(c.defId)!;
  const plan: Action[] = [];
  const spent = new Set<string>();
  const live = v.assets.filter((a) => !a.restored);
  const reach = reachableIds(v.assets, v.links);
  const gemAsset = v.assets.find((a) => a.check?.gem === true);

  const power = (d: FixDef): number => d.dmg * (d.fixPower[0] + d.fixPower[1]) / 2;
  const parts = partIds(content.recipes, 'player');
  const score = (c: CardInstance): number => {
    const d = defOf(c);
    let sc = 0;
    if (d.kind === 'fix' || d.kind === 'combo') sc = power(d as FixDef) / 10;
    else if (d.kind === 'check') sc = !gemAsset && d.reveals === 'gem' ? 5 : 1;
    else if (d.kind === 'resource') sc = 3;
    else if (d.kind === 'utility') sc = 2;
    return sc + (parts.has(c.defId) ? 100 : 0);
  };
  // Hero active. Boost needs a queued fix and scry a second step, so those finish over several calls (the batch stops there).
  const active = content.heroes.get(me.hero ?? '')?.active;
  const canActive = active !== undefined && v.me.activeUsed === false;
  const ownQueue = v.queue.filter((q) => q.seat === seat);
  if (v.me.scry && v.me.scry.length > 0) { // a scry is paid: put the best cards on top
    const order = [...v.me.scry].sort((x, y) => score(y) - score(x)).map((c) => c.iid);
    return [{ t: 'heroActive', order }];
  }
  if (canActive && active.instant.e === 'boost' && ownQueue.length > 0 && stars >= active.cost) {
    const dmgOf = (q: (typeof ownQueue)[number]): number => (content.cards.get(q.card.defId) as FixDef).dmg;
    const best = [...ownQueue].sort((x, y) => dmgOf(y) - dmgOf(x))[0]!;
    return [{ t: 'heroActive', qid: best.qid }];
  }
  if (canActive && active.instant.e === 'drawNow' && stars >= active.cost + 1 && hand.length + active.instant.n <= b.handLimit
    && hand.filter((c) => { const d = defOf(c); return d.kind === 'fix' || d.kind === 'combo'; }).length < 2) {
    return [{ t: 'heroActive' }];
  }
  // Keep the boost's price back while fixes are still to be queued.
  const reserve = canActive && active.instant.e === 'boost' && ownQueue.length === 0 ? Math.min(stars, active.cost) : 0;
  stars -= reserve;

  // 0. Gear lasts all game: equip the best affordable card while a slot is free (it also frees a hand place).
  const gearCard = slotPick(hand, me.gear?.length ?? 0, stars, content.heroes.get(me.hero ?? '')?.colours ?? [], content, 'gear');
  if (gearCard) {
    plan.push({ t: 'equip', iid: gearCard.iid });
    stars -= defOf(gearCard).cost;
    spent.add(gearCard.iid);
  }

  // 1. Gem check on the deepest unknown non-edge asset (reachable ones first).
  if (!gemAsset) {
    const card = hand.find((c) => { const d = defOf(c); return d.kind === 'check' && d.reveals === 'gem'; });
    if (card && stars >= defOf(card).cost) {
      const unknown = live.filter((a) => a.zone !== 'edge' && a.check?.gem === undefined);
      unknown.sort((x, y) => Number(reach.has(y.id)) - Number(reach.has(x.id)) || DEPTH[y.zone] - DEPTH[x.zone] || x.hp - y.hp);
      if (unknown[0]) {
        plan.push({ t: 'check', iid: card.iid, target: unknown[0].id });
        stars -= defOf(card).cost;
        spent.add(card.iid);
      }
    }
  }

  // 2. Fixes: best expected damage on the most promising reachable target.
  const linkedToGem = (id: string): boolean =>
    gemAsset !== undefined && v.links.some(([x, y]) => (x === id && y === gemAsset.id) || (y === id && x === gemAsset.id));
  const targets = live.filter((a) => reach.has(a.id)).sort((x, y) =>
    Number(y.id === gemAsset?.id) - Number(x.id === gemAsset?.id)
    || Number(linkedToGem(y.id)) - Number(linkedToGem(x.id))
    || DEPTH[y.zone] - DEPTH[x.zone] || x.hp - y.hp);
  const fixes = hand
    .filter((c) => { const d = defOf(c); return d.side === 'player' && (d.kind === 'fix' || d.kind === 'combo'); })
    .map((c) => ({ c, d: defOf(c) as FixDef }));
  const planned = new Map<string, number>();
  const hitDomains = new Map<string, Set<Domain>>(); // domains already planned against each target (for Chain)
  for (const t of targets) planned.set(t.id, 0);
  // Hop reaches one link further: the same ordering, over the wider set.
  const reachHop = reachableIds(v.assets, v.links, true);
  const hopTargets = live.filter((a) => reachHop.has(a.id)).sort((x, y) =>
    Number(y.id === gemAsset?.id) - Number(x.id === gemAsset?.id)
    || Number(linkedToGem(y.id)) - Number(linkedToGem(x.id))
    || DEPTH[y.zone] - DEPTH[x.zone] || x.hp - y.hp);
  for (const t of hopTargets) if (!planned.has(t.id)) planned.set(t.id, 0);
  const snag = (t: ViewAsset): number => t.snags.reduce((n, d) => n + d.snagPower[1], 0);
  let ti = 0;
  const queue = fixes.filter((a) => a.d.cost <= stars).sort((x, y) => power(y.d) - power(x.d));
  for (const a of queue) {
    while (ti < targets.length - 1 && planned.get(targets[ti]!.id)! >= targets[ti]!.hp * 1.3) ti++;
    let t = targets[ti];
    if (hasKeyword(a.d, 'hop')) {
      // Hop: go deeper than the plain reach allows, onto the first target that still has HP to take.
      const deeper = hopTargets.find((x) => planned.get(x.id)! < x.hp * 1.3);
      if (deeper && (!t || DEPTH[deeper.zone] > DEPTH[t.zone] || deeper.id === gemAsset?.id)) t = deeper;
    }
    if (hasKeyword(a.d, 'bypass')) {
      // Bypass: worth most against the most-snagged asset it can reach.
      const best = [...targets].filter((x) => planned.get(x.id)! < x.hp * 1.3).sort((x, y) => snag(y) - snag(x))[0];
      if (best && snag(best) > 0) t = best;
    }
    if (chainDamage(a.d) > 0) {
      // Chain: stack it behind a same-domain fix already planned for the same target.
      const behind = targets.find((x) => hitDomains.get(x.id)?.has(a.d.domain) && planned.get(x.id)! < x.hp * 1.3);
      if (behind) t = behind;
    }
    if (!t || a.d.cost > stars) continue;
    plan.push({ t: 'queueFix', iid: a.c.iid, target: t.id });
    stars -= a.d.cost;
    spent.add(a.c.iid);
    planned.set(t.id, planned.get(t.id)! + expectedDamage(a.d, t.domain, t.snags, [], b, t.lockedIn));
    if (!hitDomains.has(t.id)) hitDomains.set(t.id, new Set());
    hitDomains.get(t.id)!.add(a.d.domain);
  }

  if (reserve > 0) {
    if (plan.some((a) => a.t === 'queueFix')) return plan; // the boost follows on the next call, with the fix queued
    stars += reserve; // nothing to boost: the stars are free again
  }

  // 3. Spare stars go into resource cards (they pay back 2-4 stars next turn).
  for (const c of hand) {
    const d = defOf(c);
    if (d.side === 'player' && d.kind === 'resource' && d.cost <= stars && stars > 0) {
      plan.push({ t: 'resource', iid: c.iid });
      stars -= d.cost;
      spent.add(c.iid);
    }
  }

  // 3b. Utility cards with the stars left: draw when the hand has room, give stars to the poorest teammate, scry last
  // (a scry is ordered on the next call, so the batch stops there).
  const mates = v.seats.filter((x) => x.seat !== seat).sort((x, y) => (x.stars ?? 0) - (y.stars ?? 0));
  let scryCard: CardInstance | undefined;
  let drawn = 0; // cards the draw-now utilities already queued will add to the hand
  for (const c of hand) {
    const d = defOf(c);
    if (d.kind !== 'utility' || d.cost > stars) continue;
    if (d.instant.e === 'drawNow' && hand.length - spent.size - 1 + drawn + d.instant.n <= b.handLimit) {
      plan.push({ t: 'utility', iid: c.iid });
      drawn += d.instant.n;
      stars -= d.cost; spent.add(c.iid);
    } else if (d.instant.e === 'giveStars' && mates.length > 0 && d.instant.n > d.cost) {
      plan.push({ t: 'utility', iid: c.iid, seat: mates[0]!.seat });
      stars -= d.cost; spent.add(c.iid);
    } else if (d.instant.e === 'scry' && !scryCard) scryCard = c;
  }
  if (scryCard && stars >= defOf(scryCard).cost) return [...plan, { t: 'utility', iid: scryCard.iid }];

  // 4. Release down to the hand limit, keeping the cards worth most.
  // A scry costs little and sets up the next draw: spend leftover stars on it before the turn ends (the order follows on the next call).
  if (canActive && active.instant.e === 'scry' && stars >= active.cost + 1) return [...plan, { t: 'heroActive' }];
  const kept = hand.filter((c) => !spent.has(c.iid));
  const drop = releaseDown(kept, b.handLimit - drawn, score);
  if (drop.length > 0) plan.push({ t: 'release', iids: drop });

  plan.push({ t: 'endTurn' });
  return plan;
}

// A swap offer for a missing recipe part, from the player view alone (players see every hand).
// The simulator offers it once per turn, right after beginTurn, only when the bot's own hand
// cannot complete a recipe it holds a part of.
export function tradeOffer(s: GameState, seat: number, content: Content): Action[] {
  const v = viewFor(s, { kind: 'player', seat });
  const me = v.seats.find((x) => x.seat === seat);
  if (!me || (me.stars ?? 0) < content.balance.tradeCost) return [];
  const mine = me.hand ?? [];
  const parts = partIds(content.recipes, 'player');
  for (const recipe of content.recipes) {
    if (recipe.side !== 'player') continue;
    const have = recipe.parts.filter((p) => mine.some((c) => c.defId === p));
    if (have.length === 0 || have.length === recipe.parts.length) continue;
    const missing = recipe.parts.filter((p) => !mine.some((c) => c.defId === p));
    for (const want of missing) {
      for (const other of v.seats) {
        if (other.seat === seat) continue;
        const theirs = (other.hand ?? []).find((c) => c.defId === want);
        const spare = mine.filter((c) => !parts.has(c.defId) && content.cards.get(c.defId)?.kind !== 'fix')[0]
          ?? mine.find((c) => !parts.has(c.defId));
        if (theirs && spare) return [{ t: 'proposeTrade', to: other.seat, give: [spare.iid], take: [theirs.iid] }];
      }
    }
  }
  return [];
}

// What a seat answers to trades offered to it: accept if it keeps at least two cards, else refuse.
export function tradeResponses(s: GameState, seat: number, _content: Content): Action[] {
  const v = viewFor(s, { kind: 'player', seat });
  const hand = v.seats.find((x) => x.seat === seat)?.hand ?? [];
  const out: Action[] = [];
  for (const t of v.trades ?? []) {
    if (t.to !== seat) continue;
    const after = hand.length - t.take.length + t.give.length;
    out.push(after >= 2 ? { t: 'acceptTrade', tradeId: t.id } : { t: 'refuseTrade', tradeId: t.id });
  }
  return out;
}

// ---------------------------------------------------------------- GM bot

export function gmBot(s: GameState, content: Content, _dice: Dice, skill: BotSkill = 'normal'): Action[] {
  const v = viewFor(s, { kind: 'gm' });
  if (v.phase !== 'gm_turn') return [];
  const b = content.balance;
  const hand = v.gmHand ?? [];
  let stars = skill === 'normal' ? v.gmStars ?? 0 : Math.floor((v.gmStars ?? 0) * SKILL_SPEND[skill]);

  for (const recipe of content.recipes) {
    if (recipe.side !== 'gm') continue;
    const parts = recipeParts(hand, recipe);
    if (parts) return [{ t: 'gmCombine', recipe: recipe.id, parts }];
  }

  const defOf = (c: CardInstance): CardDef => content.cards.get(c.defId)!;
  const plan: Action[] = [];
  const spent = new Set<string>();
  const assets = v.assets.map((a) => ({ a, defs: a.snags.map((d): SnagOnAsset => ({ snagPower: d.snagPower, domain: d.domain })) }));
  const byId = new Map(assets.map((x) => [x.a.id, x] as const));
  const gem = assets.find((x) => x.a.gem && !x.a.restored);
  const counters = new Map<string, Mod[]>(v.queue.map((q) => [q.qid, q.mods]));
  const incomingOf = (id: string): number => v.queue
    .filter((q) => q.target === id)
    .reduce((sum, q) => sum + expectedDamage(content.cards.get(q.card.defId) as FixDef, byId.get(id)!.a.domain, byId.get(id)!.defs, counters.get(q.qid) ?? [], b, byId.get(id)!.a.lockedIn), 0);

  // Best snag card for an asset by marginal effective SNAG per star; null if none helps.
  // Freeze cancels one queued fix the moment it is placed, so it waits until the counters and rollbacks are planned
  // (a cancelled fix would make a later action on it illegal); every other keyword is placed by hand below, or counts as plain SNAG.
  const snagCards = hand.filter((c) => { const d = defOf(c); return d.side === 'gm' && d.kind === 'snag'; });
  let freezeOk = false;
  const bestSnag = (x: (typeof assets)[number], maxSpend: number): { c: CardInstance; gain: number; cost: number } | null => {
    const base = effectiveSnagRange(x.defs, x.a.domain, b);
    let best: { c: CardInstance; gain: number; cost: number } | null = null;
    for (const c of snagCards) {
      if (spent.has(c.iid)) continue;
      const d = defOf(c);
      if (d.kind !== 'snag' || d.cost > maxSpend) continue;
      if (!freezeOk && hasKeyword(d, 'freeze')) continue;
      const after = effectiveSnagRange([...x.defs, { snagPower: d.snagPower, domain: d.domain }], x.a.domain, b);
      const gain = (after[0] + after[1] - base[0] - base[1]) / 2 * Math.max(1, d.duration);
      if (gain > 0 && (!best || gain / (d.cost + 1) > best.gain / (best.cost + 1))) best = { c, gain, cost: d.cost };
    }
    return best;
  };
  const snag = (x: (typeof assets)[number], maxSpend: number): boolean => {
    const pick = bestSnag(x, Math.min(stars, maxSpend));
    if (!pick) return false;
    const d = defOf(pick.c);
    if (d.kind !== 'snag') return false;
    plan.push({ t: 'gmSnag', iid: pick.c.iid, target: x.a.id });
    x.defs.push({ snagPower: d.snagPower, domain: d.domain });
    stars -= d.cost;
    spent.add(pick.c.iid);
    return true;
  };

  // Hero active. Gaining stars pays for itself, so it goes first; drawing opens the hand, so the batch stops there.
  const active = content.heroes.get(v.gm.hero)?.active;
  const canActive = active !== undefined && v.gmActiveUsed === false;
  if (canActive && active.instant.e === 'drawNow' && stars >= active.cost + 1 && hand.length + active.instant.n <= b.gmHandLimit) return [{ t: 'gmHeroActive' }];
  if (canActive && active.instant.e === 'gainStars' && active.instant.n > active.cost && stars >= active.cost) {
    plan.push({ t: 'gmHeroActive' });
    stars += active.instant.n - active.cost;
  }

  // 0. Install infrastructure while a slot is free: it protects every round from now on.
  const infraCard = slotPick(hand, v.gm.infra.length, stars, content.heroes.get(v.gm.hero)?.colours ?? [], content, 'infrastructure');
  if (infraCard) {
    plan.push({ t: 'gmInstall', iid: infraCard.iid });
    stars -= defOf(infraCard).cost;
    spent.add(infraCard.iid);
  }

  // Keyword snags, placed by hand: Lock-in where it closes a good match (the card's domain is the asset's), Red Herring where fixes are coming.
  const keywordSnag = (x: (typeof assets)[number], kw: 'lockIn' | 'redHerring', maxSpend: number): boolean => {
    const c = snagCards.find((k) => {
      const d = defOf(k);
      if (spent.has(k.iid) || d.kind !== 'snag' || d.cost > maxSpend || !hasKeyword(d, kw)) return false;
      return kw === 'redHerring' || (d.domain === x.a.domain && !x.a.lockedIn.includes(d.domain));
    });
    if (!c) return false;
    const d = defOf(c);
    if (d.kind !== 'snag') return false;
    plan.push({ t: 'gmSnag', iid: c.iid, target: x.a.id });
    x.defs.push({ snagPower: d.snagPower, domain: d.domain });
    stars -= d.cost;
    spent.add(c.iid);
    return true;
  };

  // 1. The gem first: up to 40 % of the budget (70 % when it is being fixed).
  if (gem) {
    const cap = Math.floor(stars * (incomingOf(gem.a.id) > 0 ? 0.7 : 0.4));
    let left = cap;
    for (const kw of ['lockIn', 'redHerring'] as const) {
      if (kw === 'redHerring' && incomingOf(gem.a.id) <= 0) continue;
      const before = stars;
      if (keywordSnag(gem, kw, left)) left -= before - stars;
    }
    for (;;) {
      const before = stars;
      if (!snag(gem, left)) break;
      left -= before - stars;
    }
  }

  // 2. Repair the gem below half HP.
  if (gem && gem.a.hp < gem.a.maxHp / 2) {
    const card = hand.find((c) => { const d = defOf(c); return d.kind === 'repair' && d.cost <= stars && !spent.has(c.iid); });
    if (card) {
      plan.push({ t: 'gmRepair', iid: card.iid, target: gem.a.id });
      stars -= defOf(card).cost;
      spent.add(card.iid);
    }
  }

  // 3. Counter the strongest queued fixes.
  const rows = v.queue
    .map((q) => ({ q, ev: expectedDamage(content.cards.get(q.card.defId) as FixDef, byId.get(q.target)!.a.domain, byId.get(q.target)!.defs, q.mods, b, byId.get(q.target)!.a.lockedIn) }))
    .sort((x, y) => y.ev - x.ev);
  for (const r of rows) {
    const card = hand.find((c) => { const d = defOf(c); return d.kind === 'counter' && d.cost <= stars && !spent.has(c.iid); });
    if (!card || r.ev < 1) continue;
    plan.push({ t: 'gmCounter', iid: card.iid, qid: r.q.qid });
    stars -= defOf(card).cost;
    spent.add(card.iid);
  }

  // 3a. Rollback the queued fix with the highest printed FIX x DMG (the GM cannot see gear or powers, so print is all it has).
  const printed = (q: GameView['queue'][number]): number => { const d = content.cards.get(q.card.defId) as FixDef; return d.dmg * (d.fixPower[0] + d.fixPower[1]) / 2; };
  const rollbacks = hand.filter((c) => defOf(c).kind === 'rollback' && !spent.has(c.iid));
  for (const q of [...v.queue].filter((x) => !x.rolledBack).sort((x, y) => printed(y) - printed(x))) {
    const card = rollbacks.find((c) => !spent.has(c.iid) && defOf(c).cost <= stars);
    if (!card) break;
    plan.push({ t: 'gmRollback', iid: card.iid, qid: q.qid });
    stars -= defOf(card).cost;
    spent.add(card.iid);
  }

  // 3a'. Blind Spot the asset that took the most hits in the last resolution: a probe is where repeated hits come from.
  const hitsBefore = new Map<string, number>();
  const turnStart = v.events.map((e) => e.type).lastIndexOf('gmTurnBegan');
  for (let i = (turnStart < 0 ? v.events.length : turnStart) - 1; i >= 0; i--) {
    const e = v.events[i]!;
    if (e.type === 'gmTurnEnded' || e.type === 'gmTimedOut') break;
    if (e.type === 'fixResolved' && e.data.hit === true) hitsBefore.set(e.data.target as string, (hitsBefore.get(e.data.target as string) ?? 0) + 1);
  }
  const blinded = [...hitsBefore].filter(([id]) => byId.has(id) && !byId.get(id)!.a.restored).sort((x, y) => y[1] - x[1]);
  for (const [id] of blinded) {
    const card = hand.find((c) => defOf(c).kind === 'blindSpot' && !spent.has(c.iid) && defOf(c).cost <= stars);
    if (!card) break;
    plan.push({ t: 'gmBlindSpot', iid: card.iid, target: id });
    stars -= defOf(card).cost;
    spent.add(card.iid);
  }

  // 3a''. Freeze on the asset with the most incoming fixes; it cancels one of them, so it comes after every action that names a queued fix.
  const freeze = hand.find((c) => hasKeyword(defOf(c), 'freeze') && !spent.has(c.iid) && defOf(c).cost <= stars);
  if (freeze) {
    const busiest = assets.filter((x) => !x.a.restored).map((x) => ({ x, n: v.queue.filter((q) => q.target === x.a.id).length })).filter((r) => r.n > 0).sort((p, q) => q.n - p.n)[0];
    const dd = defOf(freeze);
    if (busiest && dd.kind === 'snag') {
      plan.push({ t: 'gmSnag', iid: freeze.iid, target: busiest.x.a.id });
      busiest.x.defs.push({ snagPower: dd.snagPower, domain: dd.domain });
      stars -= dd.cost;
      spent.add(freeze.iid);
    }
  }
  freezeOk = true;

  // 3b. Fortify the asset facing the most damage, when it is a real risk and the stars are there.
  if (canActive && active.instant.e === 'fortify' && stars >= active.cost) {
    const atRisk = assets.filter((x) => !x.a.restored).map((x) => ({ x, inc: incomingOf(x.a.id) + (x === gem ? 1 : 0) }))
      .sort((p, q) => q.inc - p.inc)[0];
    if (atRisk && incomingOf(atRisk.x.a.id) >= 4) {
      plan.push({ t: 'gmHeroActive', asset: atRisk.x.a.id });
      stars -= active.cost;
    }
  }

  // 4. Snag the other assets by expected incoming damage, then by reach.
  const reach = reachableIds(v.assets, v.links);
  const others = assets.filter((x) => !x.a.restored && x !== gem).map((x) => ({
    x, w: incomingOf(x.a.id) * 3 + (reach.has(x.a.id) ? 1 : 0.2) + DEPTH[x.a.zone] * 0.1,
  })).sort((p, q) => q.w - p.w);
  for (let round = 0; round < 3; round++) {
    let any = false;
    for (const o of others) {
      if (o.w < 0.5 && round > 0) continue;
      if (snag(o.x, stars)) any = true;
    }
    if (!any) break;
  }

  // 5. Spare stars into resource cards.
  for (const c of hand) {
    const d = defOf(c);
    if (d.kind === 'resource' && d.side === 'gm' && d.cost < d.gain && d.cost <= stars && !spent.has(c.iid)) {
      plan.push({ t: 'gmResource', iid: c.iid });
      stars -= d.cost;
      spent.add(c.iid);
    }
  }

  // 6. Release down to the hand limit.
  const parts = partIds(content.recipes, 'gm');
  const score = (c: CardInstance): number => {
    const d = defOf(c);
    let sc = 0;
    if (d.kind === 'snag') sc = (d.snagPower[0] + d.snagPower[1]) / 2 * d.duration / 10;
    else if (d.kind === 'counter') sc = 4;
    else if (d.kind === 'repair') sc = 3;
    else if (d.kind === 'rollback') sc = 4;
    else if (d.kind === 'blindSpot') sc = 3;
    else if (d.kind === 'resource') sc = 2;
    return sc + (parts.has(c.defId) ? 100 : 0);
  };
  const drop = releaseDown(hand.filter((c) => !spent.has(c.iid)), b.gmHandLimit, score);
  if (drop.length > 0) plan.push({ t: 'gmRelease', iids: drop });

  plan.push({ t: 'gmEndTurn' });
  return plan;
}
