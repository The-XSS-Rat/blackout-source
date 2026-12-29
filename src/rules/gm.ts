import type { Dice } from './dice.ts';
import { shuffle } from './dice.ts';
import type { Action, Actor, RuleError } from './actions.ts';
import { GEAR_SLOTS } from './actions.ts';
import { resolveFix } from './combat.ts';
import { addPendingStars, gmBudget, scaledHp } from './economy.ts';
import { draw } from './decks.ts';
import { costFor, gmPassives, sumMods } from './effects.ts';
import type { AssetState } from './board.ts';
import type { CardInstance, GameEvent, GameState, Mod, QueuedFix } from './state.ts';
import { newIid, pushEvent } from './state.ts';
import type { FixDef, Content, Domain } from './types.ts';
import type { SnagOnAsset } from './combat.ts';
import { RED_HERRING_FIX, RECLAIM_STARS, chainDamage, hasKeyword, withoutStrongest } from './keywords.ts';
import { colourOf } from './types.ts';

type GmAction = Extract<Action, { t: `gm${string}` | 'endGame' }>;

function takeCard(hand: CardInstance[], iid: string): CardInstance | null {
  const i = hand.findIndex((x) => x.iid === iid);
  return i < 0 ? null : hand.splice(i, 1)[0]!;
}

// Entry point for every gm* action and endGame; the caller has cloned the state.
export function gmAction(
  s: GameState, content: Content, dice: Dice, out: GameEvent[], actor: Actor, a: GmAction,
): RuleError | null {
  if (a.t === 'endGame') {
    if (actor.kind !== 'admin') return 'not_allowed';
    s.phase = 'ended';
    s.winner = null;
    pushEvent(s, out, { type: 'gameEnded', all: { winner: null, ...(a.reason && { reason: a.reason }) } });
    return null;
  }
  if (a.t === 'gmTimeout') {
    if (actor.kind !== 'system') return 'not_allowed';
    if (s.phase !== 'gm_turn') return 'wrong_phase';
    const limit = content.balance.gmHandLimit + gmPassives(s, content).handLimit;
    while (s.gm.hand.length > limit) s.gmDiscard.push(s.gm.hand.pop()!);
    s.gm.missedTurns += 1;
    pushEvent(s, out, { type: 'gmTimedOut', all: { missed: s.gm.missedTurns } });
    resolveRotation(s, content, dice, out);
    return null;
  }
  if (actor.kind !== 'gm') return 'not_allowed';
  if (s.phase !== 'gm_turn') return 'wrong_phase';
  switch (a.t) {
    case 'gmSnag': return snag(s, content, dice, out, a.iid, a.target);
    case 'gmCounter': return counter(s, content, out, a.iid, a.qid);
    case 'gmRollback': return rollback(s, content, out, a.iid, a.qid);
    case 'gmBlindSpot': return blindSpot(s, content, out, a.iid, a.target);
    case 'gmInstall': return install(s, content, out, a.iid, a.replace);
    case 'gmHeroActive': return heroActive(s, content, dice, out, a.asset);
    case 'gmRepair': return repair(s, content, out, a.iid, a.target);
    case 'gmResource': return resource(s, content, out, a.iid);
    case 'gmCombine': return combine(s, content, out, a.recipe, a.parts);
    case 'gmRelease': return release(s, out, a.iids);
    case 'gmEndTurn':
      if (s.gm.hand.length > content.balance.gmHandLimit + gmPassives(s, content).handLimit) return 'hand_over_limit';
      s.gm.missedTurns = 0;
      pushEvent(s, out, { type: 'gmTurnEnded', all: { rotation: s.rotation } });
      resolveRotation(s, content, dice, out);
      return null;
  }
}

// Start of the GM turn: rescale for joiners, set the budget, draw, fix the queue order.
export function enterGmTurn(s: GameState, content: Content, dice: Dice, out: GameEvent[]): void {
  const b = content.balance;
  const players = s.seats.length;
  if (players !== s.playersAtLastGmTurn) {
    for (const a of s.assets) {
      if (a.restored) continue;
      const newMax = scaledHp(a.baseHp, players, s.config.difficulty, b);
      a.hp += newMax - a.maxHp;
      a.maxHp = newMax;
    }
    s.playersAtLastGmTurn = players;
  }
  const p = gmPassives(s, content);
  s.gm.activeUsed = false;
  s.gm.stars = gmBudget(s.config.tutorial ? 5 : players, s.config.difficulty, b) + p.income + s.gm.pendingStars; // a tutorial game keeps the five-player budget, as at the start
  s.gm.pendingStars = 0;
  s.gm.hand.push(...draw(s.gmDeck, s.gmDiscard, b.gmDraw + p.draw, dice, content));
  s.gmQueueOrder = shuffle(s.queue.map((q) => q.qid), dice);
  s.phase = 'gm_turn';
  pushEvent(s, out, { type: 'gmTurnBegan', all: { rotation: s.rotation } });
}

function snag(s: GameState, content: Content, dice: Dice, out: GameEvent[], iid: string, target: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'snag') return 'wrong_card_kind';
  const asset = s.assets.find((x) => x.id === target);
  if (!asset) return 'unknown_target';
  if (asset.restored) return 'not_allowed';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  takeCard(s.gm.hand, iid);
  const redHerring = hasKeyword(def, 'redHerring');
  asset.snags.push({
    iid, defId: def.id, snagPower: def.snagPower, domain: def.domain, remaining: def.duration + gmPassives(s, content).duration,
    ...(redHerring ? { concealed: true } : {}),
  });
  // Lock-in closes the good match for good: it stays even after the snag expires.
  if (hasKeyword(def, 'lockIn') && def.domain !== 'any' && !asset.lockedIn.includes(def.domain)) asset.lockedIn.push(def.domain);
  pushEvent(s, out, { type: 'snagPlaced', all: { target }, players: { card: redHerring ? 'hidden' : def.id }, gm: { card: def.id } });
  if (hasKeyword(def, 'freeze')) freeze(s, content, dice, out, target);
  return null;
}

// Freeze: the queued fix on this asset with the lowest printed cost is cancelled, no refund (ties: dice).
function freeze(s: GameState, content: Content, dice: Dice, out: GameEvent[], target: string): void {
  const cost = (q: QueuedFix): number => content.cards.get(q.card.defId)?.cost ?? 0;
  const here = s.queue.filter((q) => q.target === target);
  if (here.length === 0) return;
  const lowest = Math.min(...here.map(cost));
  const tied = here.filter((q) => cost(q) === lowest);
  const q = tied.length === 1 ? tied[0]! : tied[dice.int(0, tied.length - 1)]!;
  s.queue = s.queue.filter((x) => x.qid !== q.qid);
  s.gmQueueOrder = s.gmQueueOrder.filter((x) => x !== q.qid);
  s.seats[q.seat]!.discard.push(q.card);
  pushEvent(s, out, { type: 'fixFrozen', all: { qid: q.qid, card: q.card.defId }, players: { seat: q.seat } });
}

// Rollback: the queued fix loses its gear, hero, active and probe bonuses at resolution.
function rollback(s: GameState, content: Content, out: GameEvent[], iid: string, qid: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'rollback') return 'wrong_card_kind';
  const q = s.queue.find((x) => x.qid === qid);
  if (!q) return 'unknown_target';
  if (q.rolledBack) return 'not_allowed';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  q.rolledBack = true;
  pushEvent(s, out, { type: 'fixRolledBack', all: { qid } });
  return null;
}

// Blind Spot: removes the asset's probe; only the GM learns whether there was one.
function blindSpot(s: GameState, content: Content, out: GameEvent[], iid: string, target: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'blindSpot') return 'wrong_card_kind';
  const asset = s.assets.find((x) => x.id === target);
  if (!asset) return 'unknown_target';
  if (asset.restored) return 'not_allowed';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  const found = asset.probe;
  asset.probe = false;
  pushEvent(s, out, { type: 'blindSpotUsed', all: { target }, gm: { found } });
  return null;
}

function counter(s: GameState, content: Content, out: GameEvent[], iid: string, qid: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'counter') return 'wrong_card_kind';
  const q = s.queue.find((x) => x.qid === qid);
  if (!q) return 'unknown_target';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  q.mods.push({ src: 'counter', fixPower: -def.fixMinus });
  pushEvent(s, out, { type: 'fixCountered', all: { qid, card: def.id } });
  return null;
}

// Infrastructure is public. Like equip, checked in full before anything is paid or moved.
function install(s: GameState, content: Content, out: GameEvent[], iid: string, replace: string | undefined): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'infrastructure') return 'wrong_card_kind';
  const colour = colourOf(def);
  if (colour !== null && !content.heroes.get(s.gm.hero)!.colours.includes(colour)) return 'off_colour';
  const replaced = replace === undefined ? -1 : s.gm.infra.findIndex((x) => x.iid === replace);
  if (replace !== undefined && replaced < 0) return 'not_allowed';
  if (replaced < 0 && s.gm.infra.length >= GEAR_SLOTS) return 'slots_full';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  if (replaced >= 0) s.gmDiscard.push(s.gm.infra.splice(replaced, 1)[0]!);
  s.gm.infra.push(takeCard(s.gm.hand, iid)!);
  pushEvent(s, out, { type: 'infraInstalled', all: { card: def.id } });
  return null;
}

// The GM hero's active (spec 21.11(4)): GM turn, once per turn, checked in full before anything is paid.
function heroActive(s: GameState, content: Content, dice: Dice, out: GameEvent[], assetId: string | undefined): RuleError | null {
  const hero = content.heroes.get(s.gm.hero)!;
  const { cost, instant } = hero.active;
  if (s.gm.activeUsed) return 'active_used';
  let asset: AssetState | undefined;
  switch (instant.e) {
    case 'fortify':
      asset = typeof assetId === 'string' ? s.assets.find((x) => x.id === assetId) : undefined;
      if (!asset || asset.restored) return 'bad_target';
      break;
    case 'gainStars': case 'drawNow': break;
    default: return 'wrong_card_kind'; // a player instant on a GM hero: content validation keeps this out
  }
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gm.activeUsed = true;
  if (asset) asset.fortify += instant.n;
  else if (instant.e === 'gainStars') s.gm.stars += instant.n;
  else if (instant.e === 'drawNow') s.gm.hand.push(...draw(s.gmDeck, s.gmDiscard, instant.n, dice, content));
  pushEvent(s, out, { type: 'gmHeroActiveUsed', all: asset ? { hero: hero.id, asset: asset.id } : { hero: hero.id } });
  return null;
}

function repair(s: GameState, content: Content, out: GameEvent[], iid: string, target: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'repair') return 'wrong_card_kind';
  const asset = s.assets.find((x) => x.id === target);
  if (!asset) return 'unknown_target';
  if (asset.restored) return 'not_allowed';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  asset.hp = Math.min(asset.maxHp, asset.hp + def.heal + gmPassives(s, content).heal);
  asset.probe = false; // silently: nobody is told whether there was one
  pushEvent(s, out, { type: 'assetRepaired', all: { target, card: def.id } });
  return null;
}

function resource(s: GameState, content: Content, out: GameEvent[], iid: string): RuleError | null {
  const c = s.gm.hand.find((x) => x.iid === iid);
  if (!c) return 'not_in_hand';
  const def = content.cards.get(c.defId);
  if (!def || def.side !== 'gm' || def.kind !== 'resource') return 'wrong_card_kind';
  const cost = costFor(def, gmPassives(s, content));
  if (s.gm.stars < cost) return 'not_enough_stars';
  s.gm.stars -= cost;
  s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  s.gm.pendingStars += def.gain;
  pushEvent(s, out, { type: 'gmResourceUsed', all: { card: def.id } });
  return null;
}

function combine(s: GameState, content: Content, out: GameEvent[], recipeId: string, parts: string[]): RuleError | null {
  const recipe = content.recipes.find((r) => r.id === recipeId);
  if (!recipe || recipe.side !== 'gm') return 'unknown_recipe';
  if (new Set(parts).size !== parts.length) return 'not_in_hand';
  const cards = parts.map((iid) => s.gm.hand.find((x) => x.iid === iid));
  if (cards.some((x) => !x)) return 'not_in_hand';
  const have = cards.map((x) => x!.defId).sort();
  const want = [...recipe.parts].sort();
  if (have.length !== want.length || have.some((d, i) => d !== want[i])) return 'unknown_recipe';
  for (const iid of parts) s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  s.gm.hand.push({ iid: newIid(s, 'g'), defId: recipe.result });
  pushEvent(s, out, { type: 'gmCombined', all: { recipe: recipe.id, result: recipe.result } });
  return null;
}

function release(s: GameState, out: GameEvent[], iids: string[]): RuleError | null {
  if (new Set(iids).size !== iids.length || iids.some((i) => !s.gm.hand.some((x) => x.iid === i))) return 'not_in_hand';
  for (const iid of iids) s.gmDiscard.push(takeCard(s.gm.hand, iid)!);
  pushEvent(s, out, { type: 'gmReleased', all: { count: iids.length } });
  return null;
}

function end(s: GameState, out: GameEvent[], winner: 'players' | 'gm'): void {
  s.winner = winner;
  s.phase = 'ended';
  pushEvent(s, out, { type: 'gameEnded', all: { winner } });
}

// Resolve the whole queue, then tick snags and move to the next rotation or the end.
export function resolveRotation(s: GameState, content: Content, dice: Dice, out: GameEvent[]): void {
  const b = content.balance;
  const gm = gmPassives(s, content);
  let gemFell = false;
  // Domains that have already hit each asset in this resolution (the Chain keyword reads it).
  const hitBy = new Map<string, Set<Domain>>();
  for (const q of shuffle(s.queue, dice)) {
    const asset = s.assets.find((x) => x.id === q.target)!;
    const def = content.cards.get(q.card.defId) as FixDef;
    const seat = s.seats[q.seat]!;
    if (asset.restored) {
      addPendingStars(seat, q.paid ?? def.cost, b); // refunded at the seat's next turn, on top of its refill
      pushEvent(s, out, { type: 'fixCancelled', all: { target: q.target, card: def.id }, players: { seat: q.seat, qid: q.qid } });
      continue;
    }
    const fired: string[] = [];
    // A probe, even one made earlier in this resolution, helps the fix that is about to roll.
    // A rollback strips the gear, hero, active and probe bonuses (also a probe made earlier in this resolution).
    let mods: Mod[] = q.rolledBack ? q.mods.filter((m) => m.src !== 'gear' && m.src !== 'hero' && m.src !== 'active' && m.src !== 'probe') : q.mods;
    if (asset.probe && !q.rolledBack) mods = [...mods, { src: 'probe', fixPower: b.probeFixPower }];
    // A redHerring snag placed since the last resolution drags every fix on its asset down.
    if (asset.snags.some((d) => d.concealed)) mods = [...mods, { src: 'redHerring', fixPower: -RED_HERRING_FIX }];
    let snags: SnagOnAsset[] = asset.snags;
    if (hasKeyword(def, 'bypass')) {
      const z = withoutStrongest(asset.snags);
      snags = z.rest;
      if (z.ignored) fired.push('bypass');
    }
    const chain = hitBy.get(asset.id)?.has(def.domain) ? chainDamage(def) : 0;
    if (chain > 0) fired.push('chain');
    const r = resolveFix(
      { card: def, assetDomain: asset.domain, snags, mods, snagBonus: gm.snagPower(asset.domain) + asset.fortify, extraDmg: chain, lockedIn: asset.lockedIn.includes(def.domain), balance: b }, dice,
    );
    const why = r.hit ? def.why.hit : def.why.miss;
    // The GM's aggregate is one total of every bonus (gear, hero, active, probe, redHerring) so the rolled FIX always fits the printed range plus the total:
    // leaving a probe's FIX out would let a roll above the range give the probe away.
    const shown = sumMods(mods);
    if (r.hit) {
      asset.hp = Math.max(0, asset.hp - r.damage);
      if (asset.hp === 0) { asset.restored = true; asset.probe = false; }
      if (!hitBy.has(asset.id)) hitBy.set(asset.id, new Set());
      hitBy.get(asset.id)!.add(def.domain);
      if (hasKeyword(def, 'reclaim')) {
        addPendingStars(seat, RECLAIM_STARS, b);
        fired.push('reclaim');
      }
    }
    const probed = r.hit && !asset.restored && !asset.probe && hasKeyword(def, 'probe');
    if (probed) { asset.probe = true; fired.push('probe'); }
    pushEvent(s, out, {
      type: 'fixResolved',
      all: {
        target: q.target, card: def.id, rolls: r.rolls, crit: r.crit, goodMatch: r.goodMatch, hitChance: r.hitChance, hit: r.hit, damage: r.damage, why,
        bonus: { fixPower: shown.fixPower, dmg: shown.dmg },
      },
      players: { seat: q.seat, qid: q.qid, mods: mods.map((m) => ({ ...m })), fired, rolledBack: q.rolledBack === true },
    });
    if (probed) pushEvent(s, out, { type: 'probePlaced', players: { seat: q.seat, target: asset.id } });
    if (asset.restored && asset.gem) { gemFell = true; break; }
  }
  for (const a of s.assets) {
    a.fortify = 0; // a fortify lasts this resolution only
    // A redHerring is one-shot and secret: once the resolution is over, players see what it was.
    for (const d of a.snags.filter((x) => x.concealed)) {
      delete d.concealed;
      pushEvent(s, out, { type: 'redHerringRevealed', players: { target: a.id, card: d.defId } });
    }
  }
  for (const q of s.queue) s.seats[q.seat]!.discard.push(q.card);
  s.queue = [];
  s.gmQueueOrder = [];
  s.trades = [];
  s.checkThisRotation = [];
  if (gemFell) return end(s, out, 'players');
  for (const a of s.assets) {
    for (const d of a.snags) d.remaining -= 1;
    for (const d of a.snags.filter((x) => x.remaining <= 0)) s.gmDiscard.push({ iid: d.iid, defId: d.defId });
    a.snags = a.snags.filter((x) => x.remaining > 0);
  }
  if (s.rotation >= s.config.roundCap) return end(s, out, 'gm');
  s.rotation += 1;
  const first = s.turnOrder.findIndex((n) => !s.seats[n]!.away);
  if (first < 0) {
    // Every seat is away. The first such rotation still gets a GM turn; a second in a row
    // pauses the game so the GM cannot win by stalling against an absent table.
    s.allAwayRotations += 1;
    s.turnIndex = s.turnOrder.length;
    if (s.allAwayRotations >= 2) {
      s.phase = 'paused';
      pushEvent(s, out, { type: 'paused', all: {} });
      return;
    }
    enterGmTurn(s, content, dice, out);
    return;
  }
  s.allAwayRotations = 0;
  s.turnIndex = first;
  s.phase = 'player_turn';
}
