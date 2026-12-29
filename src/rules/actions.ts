import type { Dice } from './dice.ts';
import { shuffle } from './dice.ts';
import { buildBoard, pickTemplate, reachable } from './board.ts';
import { effectiveSnagRange } from './combat.ts';
import { turnStars, addPendingStars, gmBudget } from './economy.ts';
import type { BoardTemplate, Content, Instant, Range } from './types.ts';
import type { CardInstance, GameEvent, GameState, QueuedFix, Seat } from './state.ts';
import { advance, newIid, pushEvent } from './state.ts';
import { deckForGame, draw, validateDeck } from './decks.ts';
import { enterGmTurn, gmAction } from './gm.ts';
import { colourOf } from './types.ts';
import { hasKeyword } from './keywords.ts';
import { costFor, freezeMods, gmPassives, seatPassives } from './effects.ts';

export type Actor = { kind: 'player'; seat: number } | { kind: 'gm' } | { kind: 'system' } | { kind: 'admin' };

export type Action =
  | { t: 'join'; hero: string; deck: string[] } | { t: 'leave'; seat: number } | { t: 'start' } | { t: 'back' }
  | { t: 'setGemZone'; zone: 'access' | 'distribution' | 'core' | null }
  | { t: 'beginTurn'; quizCorrect: boolean }
  | { t: 'combine'; recipe: string; parts: string[] }
  | { t: 'queueFix'; iid: string; target: string }
  | { t: 'equip'; iid: string; replace?: string }
  | { t: 'heroActive'; qid?: string; seat?: number; order?: string[] }
  | { t: 'check'; iid: string; target: string }
  | { t: 'utility'; iid: string; seat?: number; order?: string[] }
  | { t: 'resource'; iid: string }
  | { t: 'release'; iids: string[] }
  | { t: 'endTurn' } | { t: 'timeout' }
  | { t: 'proposeTrade'; to: number; give: string[]; take: string[] }
  | { t: 'acceptTrade'; tradeId: string } | { t: 'refuseTrade'; tradeId: string }
  | { t: 'gmSnag'; iid: string; target: string } | { t: 'gmCounter'; iid: string; qid: string }
  | { t: 'gmRepair'; iid: string; target: string } | { t: 'gmResource'; iid: string }
  | { t: 'gmCombine'; recipe: string; parts: string[] } | { t: 'gmRelease'; iids: string[] }
  | { t: 'gmInstall'; iid: string; replace?: string }
  | { t: 'gmHeroActive'; asset?: string }
  | { t: 'gmRollback'; iid: string; qid: string } | { t: 'gmBlindSpot'; iid: string; target: string }
  | { t: 'gmEndTurn' } | { t: 'gmTimeout' } | { t: 'endGame'; reason?: 'cards_changed' };

export type RuleError = 'wrong_phase' | 'not_your_turn' | 'not_in_hand' | 'not_enough_stars' | 'unreachable'
  | 'hand_over_limit' | 'unknown_recipe' | 'must_begin_turn' | 'already_began' | 'game_full'
  | 'join_closed' | 'not_enough_players' | 'unknown_target' | 'wrong_card_kind' | 'not_allowed' | 'illegal_deck'
  | 'no_template' | 'slots_full' | 'off_colour' | 'active_used' | 'bad_target';

// How many gear cards a seat can have equipped, and infrastructure cards the GM can have installed.
export const GEAR_SLOTS = 3;

// `events` are the raw engine events (every part, global seq). Never send them to a client:
// use eventsForViewer (views.ts) to get a viewer's filtered, positionally numbered events.
export type Outcome = { ok: true; state: GameState; events: GameEvent[] } | { ok: false; error: RuleError };

interface Ctx { s: GameState; content: Content; dice: Dice; out: GameEvent[] }

export function applyAction(state: GameState, actor: Actor, action: Action, content: Content, dice: Dice): Outcome {
  return applyActionInPlace(structuredClone(state), actor, action, content, dice);
}

// Same as applyAction but mutates the given state and returns it. A rejected action may leave
// the state partly changed, so only callers that treat a rejection as fatal (the simulator)
// should use it.
export function applyActionInPlace(s: GameState, actor: Actor, action: Action, content: Content, dice: Dice): Outcome {
  const out: GameEvent[] = [];
  const error = dispatch({ s, content, dice, out }, actor, action);
  if (error) return { ok: false, error };
  return { ok: true, state: s, events: out };
}

function dispatch(c: Ctx, actor: Actor, a: Action): RuleError | null {
  const { s } = c;
  if (s.phase === 'ended') return 'wrong_phase';
  if (s.phase === 'paused') {
    // Everyone is away: only a returning seat resumes the game, or an admin ends it.
    if (a.t === 'endGame' && actor.kind === 'admin') return gmAction(s, c.content, c.dice, c.out, actor, a);
    if (a.t !== 'back') return 'wrong_phase';
  }
  if (a.t === 'join') return actor.kind === 'system' ? join(c, a.hero, a.deck) : 'not_allowed';
  if (a.t === 'leave') return actor.kind === 'system' ? leave(c, a.seat) : 'not_allowed';
  if (s.phase === 'lobby') {
    if (a.t === 'endGame') return gmAction(s, c.content, c.dice, c.out, actor, a);
    if (a.t === 'start') return actor.kind === 'gm' ? start(c) : 'not_allowed';
    if (a.t === 'setGemZone') {
      if (actor.kind !== 'gm') return 'not_allowed';
      if (a.zone === null) delete s.config.gemZone;
      else if (['access', 'distribution', 'core'].includes(a.zone)) s.config.gemZone = a.zone;
      else return 'not_allowed';
      return null;
    }
    return 'wrong_phase';
  }
  if (a.t === 'setGemZone') return 'wrong_phase';
  if (a.t === 'start') return 'wrong_phase';
  if (a.t === 'back') {
    if (actor.kind !== 'player') return 'not_allowed';
    const seat = s.seats[actor.seat];
    if (!seat) return 'not_allowed';
    seat.away = false;
    seat.skips = 0;
    pushEvent(s, c.out, { type: 'seatBack', all: { seat: seat.seat } });
    if (s.phase === 'paused') {
      s.allAwayRotations = 0;
      s.turnIndex = s.turnOrder.findIndex((n) => !s.seats[n]!.away);
      s.phase = 'player_turn';
      pushEvent(s, c.out, { type: 'resumed', all: {} });
    }
    return null;
  }
  if (a.t === 'timeout') {
    if (actor.kind !== 'system') return 'not_allowed';
    return s.phase === 'player_turn' ? timeout(c) : 'wrong_phase';
  }
  if (a.t.startsWith('gm') || a.t === 'endGame') return gmAction(s, c.content, c.dice, c.out, actor, a as Parameters<typeof gmAction>[5]);
  if (a.t === 'proposeTrade' || a.t === 'acceptTrade' || a.t === 'refuseTrade') return tradeAction(c, actor, a);
  if (s.phase !== 'player_turn') return 'wrong_phase';
  if (actor.kind !== 'player') return 'not_allowed';
  const seat = s.seats[s.turnOrder[s.turnIndex]!]!;
  if (actor.seat !== seat.seat) return 'not_your_turn';
  if (a.t === 'beginTurn') return seat.began ? 'already_began' : beginTurn(c, seat, a.quizCorrect);
  if (!seat.began) return 'must_begin_turn';
  switch (a.t) {
    case 'combine': return combine(c, seat, a.recipe, a.parts);
    case 'queueFix': return queueFix(c, seat, a.iid, a.target);
    case 'equip': return equip(c, seat, a.iid, a.replace);
    case 'heroActive': return heroActive(c, seat, a);
    case 'check': return check(c, seat, a.iid, a.target);
    case 'utility': return utility(c, seat, a);
    case 'resource': return resource(c, seat, a.iid);
    case 'release': return release(c, seat, a.iids);
    case 'endTurn': return endTurn(c, seat);
    default: return 'not_allowed';
  }
}

function join(c: Ctx, hero: string, deckIds: string[]): RuleError | null {
  const { s, content, dice, out } = c;
  const late = s.phase !== 'lobby';
  if (late && (s.config.type !== 'open' || s.rotation > content.balance.lateJoinUntilRotation)) return 'join_closed';
  if (s.seats.length >= s.config.maxSeats) return 'game_full';
  const tutorial = s.config.tutorial !== undefined; // the guide's decks are fixed lists: only known player cards are required, and they are not shuffled
  if (tutorial ? deckIds.length === 0 || !deckIds.every((id) => content.cards.get(id)?.side === 'player') : validateDeck(hero, deckIds, 'player', content).length > 0) return 'illegal_deck';
  const filtered = tutorial ? { ok: true as const, cards: deckIds } : deckForGame(deckIds, s.config.difficulty, content);
  if (!filtered.ok) return 'illegal_deck';
  const seat: Seat = {
    seat: s.seats.length, hero, gear: [], activeUsed: false, stars: turnStars(s.rotation, content.balance, tutorial), hand: [], deck: [], discard: [],
    pendingStars: 0, skips: 0, away: false, began: false,
  };
  seat.deck = (tutorial ? [...filtered.cards] : shuffle(filtered.cards, dice)).map((defId) => ({ iid: newIid(s, 'p'), defId }));
  s.seats.push(seat);
  if (late) {
    s.turnOrder.push(seat.seat);
    seat.hand = draw(seat.deck, seat.discard, content.balance.openingHand, dice, content);
  }
  pushEvent(s, out, { type: 'joined', all: { seat: seat.seat }, players: { hero } });
  return null;
}

// Lobby only: a seat leaves (an admin removes a bot). Later seats move down one, so seat numbers stay 0..n-1.
function leave(c: Ctx, n: number): RuleError | null {
  const { s, out } = c;
  if (s.phase !== 'lobby') return 'wrong_phase';
  if (!Number.isInteger(n) || !s.seats[n]) return 'not_allowed';
  s.seats.splice(n, 1);
  s.seats.forEach((x, i) => { x.seat = i; });
  pushEvent(s, out, { type: 'left', all: { seat: n } });
  return null;
}

function start(c: Ctx): RuleError | null {
  const { s, content, dice, out } = c;
  if (s.seats.length < (s.config.tutorial ? 1 : 2)) return 'not_enough_players';
  const n = s.seats.length;
  // A tutorial game scales like a five-player game, so the lesson's own asset HP and the GM budget are the ones written in the content.
  const scale = s.config.tutorial ? 5 : n;
  let template: BoardTemplate;
  try {
    template = s.config.tutorial ? s.config.tutorial.board : pickTemplate(content.boards, n);
  } catch (e) {
    if (e instanceof Error && e.message === 'no_template') return 'no_template';
    throw e;
  }
  s.turnOrder = shuffle(s.seats.map((x) => x.seat), dice);
  if (!s.config.tutorial) s.gmDeck = shuffle(s.gmDeck, dice);
  const gmColours = content.heroes.get(s.config.gmHero)!.colours;
  s.assets = buildBoard(template, scale, s.config.difficulty, gmColours, s.config.gemZone, content.balance, dice, content.assetNames);
  s.links = template.links.map(([x, y]) => [x, y]);
  for (const seat of s.seats) seat.hand = draw(seat.deck, seat.discard, content.balance.openingHand, dice, content);
  s.gm.stars = gmBudget(scale, s.config.difficulty, content.balance);
  s.rotation = 1;
  s.turnIndex = 0;
  s.phase = 'player_turn';
  s.playersAtLastGmTurn = n;
  pushEvent(s, out, { type: 'started', all: { players: n } });
  return null;
}

function beginTurn(c: Ctx, seat: Seat, quizCorrect: boolean): RuleError | null {
  const { s, content, dice, out } = c;
  const b = content.balance;
  const p = seatPassives(s, seat.seat, content);
  seat.stars = Math.min(b.playerStarCap, turnStars(s.rotation, b, s.config.tutorial !== undefined) + p.income + seat.pendingStars);
  seat.pendingStars = 0;
  seat.activeUsed = false; // once per rotation: resets at the seat's own turn, even after a timed-out one
  const n = b.drawPerTurn + (quizCorrect ? b.quizBonusDraw : 0) + p.draw;
  const drawn = draw(seat.deck, seat.discard, n, dice, content);
  seat.hand.push(...drawn);
  seat.began = true;
  pushEvent(s, out, { type: 'turnBegan', all: { seat: seat.seat }, players: { drew: drawn.length } });
  return null;
}

function take(seat: Seat, iid: string): CardInstance | null {
  const i = seat.hand.findIndex((x) => x.iid === iid);
  return i < 0 ? null : seat.hand.splice(i, 1)[0]!;
}

function combine(c: Ctx, seat: Seat, recipeId: string, parts: string[]): RuleError | null {
  const { s, content, out } = c;
  const recipe = content.recipes.find((r) => r.id === recipeId);
  if (!recipe || recipe.side !== 'player') return 'unknown_recipe';
  if (new Set(parts).size !== parts.length) return 'not_in_hand';
  const cards = parts.map((iid) => seat.hand.find((x) => x.iid === iid));
  if (cards.some((x) => !x)) return 'not_in_hand';
  const have = cards.map((x) => x!.defId).sort();
  const want = [...recipe.parts].sort();
  if (have.length !== want.length || have.some((d, i) => d !== want[i])) return 'unknown_recipe';
  for (const iid of parts) seat.discard.push(take(seat, iid)!);
  seat.hand.push({ iid: newIid(s, 'p'), defId: recipe.result });
  pushEvent(s, out, { type: 'combined', players: { seat: seat.seat, recipe: recipe.id, result: recipe.result } });
  return null;
}

function queueFix(c: Ctx, seat: Seat, iid: string, target: string): RuleError | null {
  const { s, content, dice, out } = c;
  const card = seat.hand.find((x) => x.iid === iid);
  if (!card) return 'not_in_hand';
  const def = content.cards.get(card.defId);
  if (!def || def.side !== 'player' || (def.kind !== 'fix' && def.kind !== 'combo')) return 'wrong_card_kind';
  if (!s.assets.some((x) => x.id === target)) return 'unknown_target';
  if (!reachable(s.assets, s.links, { hop: hasKeyword(def, 'hop') }).has(target)) return 'unreachable';
  const cost = costFor(def, seatPassives(s, seat.seat, content));
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  take(seat, iid);
  const qid = freshId(dice, (x) => s.queue.some((q) => q.qid === x));
  s.queue.push({ qid, seat: seat.seat, card, target, mods: freezeMods(s, seat.seat, def.domain, content), paid: cost });
  pushEvent(s, out, { type: 'fixQueued', players: { seat: seat.seat, card: card.defId, target, qid } });
  return null;
}

// Gear leaves the hand for a slot: it is checked in full before anything is paid or moved.
function equip(c: Ctx, seat: Seat, iid: string, replace: string | undefined): RuleError | null {
  const { s, content, out } = c;
  const card = seat.hand.find((x) => x.iid === iid);
  if (!card) return 'not_in_hand';
  const def = content.cards.get(card.defId);
  if (!def || def.side !== 'player' || def.kind !== 'gear') return 'wrong_card_kind';
  const colour = colourOf(def);
  if (colour !== null && !content.heroes.get(seat.hero)!.colours.includes(colour)) return 'off_colour';
  const replaced = replace === undefined ? -1 : seat.gear.findIndex((x) => x.iid === replace);
  if (replace !== undefined && replaced < 0) return 'not_allowed';
  if (replaced < 0 && seat.gear.length >= GEAR_SLOTS) return 'slots_full';
  const cost = costFor(def, seatPassives(s, seat.seat, content));
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  if (replaced >= 0) seat.discard.push(seat.gear.splice(replaced, 1)[0]!);
  seat.gear.push(take(seat, iid)!);
  pushEvent(s, out, { type: 'gearEquipped', players: { seat: seat.seat, card: card.defId } });
  return null;
}

// The one-shot effects a hero active and a utility card share. `checkInstant` validates everything before anything is paid
// or changed; `runInstant` then applies the effect and returns the extra event fields.
type Resolved = { queued?: QueuedFix; to?: Seat };
type InstantArgs = { qid?: string; seat?: number; order?: string[] };

function checkInstant(s: GameState, seat: Seat, instant: Instant, a: InstantArgs): RuleError | Resolved {
  switch (instant.e) {
    case 'boost': {
      const queued = typeof a.qid === 'string' ? s.queue.find((q) => q.qid === a.qid && q.seat === seat.seat) : undefined;
      return queued ? { queued } : 'bad_target';
    }
    case 'giveStars': {
      const to = Number.isInteger(a.seat) ? s.seats[a.seat!] : undefined;
      return !to || to.seat === seat.seat ? 'bad_target' : { to };
    }
    case 'scry': {
      if (a.order !== undefined && !Array.isArray(a.order)) return 'bad_target';
      if (a.order !== undefined) { // one step: a wrong order is refused before anything is paid
        const k = Math.min(instant.n, seat.deck.length);
        const want = seat.deck.slice(0, k).map((x) => x.iid).sort();
        const got = [...a.order].sort();
        if (got.length !== want.length || got.some((x, i) => x !== want[i])) return 'bad_target';
      }
      return {};
    }
    case 'drawNow': return {};
    default: return 'wrong_card_kind'; // a gm instant on a player hero: content validation keeps this out
  }
}

function reorderTop(seat: Seat, k: number, order: string[] | undefined): RuleError | null {
  const want = seat.deck.slice(0, k).map((x) => x.iid).sort();
  const got = Array.isArray(order) ? [...order].sort() : null;
  if (!got || got.length !== want.length || got.some((x, i) => x !== want[i])) return 'bad_target';
  const byIid = new Map(seat.deck.slice(0, k).map((x) => [x.iid, x] as const));
  seat.deck.splice(0, k, ...order!.map((iid) => byIid.get(iid)!));
  return null;
}

function runInstant(c: Ctx, seat: Seat, instant: Instant, a: InstantArgs, r: Resolved): { qid?: string; to?: number } {
  const { content, dice } = c;
  const ev: { qid?: string; to?: number } = {};
  if (r.queued) {
    r.queued.mods.push({ src: 'active', fixPower: instant.n });
    ev.qid = r.queued.qid;
  } else if (r.to) {
    addPendingStars(r.to, instant.n, content.balance);
    ev.to = r.to.seat;
  } else if (instant.e === 'drawNow') {
    seat.hand.push(...draw(seat.deck, seat.discard, instant.n, dice, content));
  } else if (instant.e === 'scry') {
    const k = Math.min(instant.n, seat.deck.length);
    if (a.order !== undefined) reorderTop(seat, k, a.order);
    else if (k > 0) seat.scry = k; // an empty deck has nothing to show, so no second step is left open
  }
  return ev;
}

// A hero active (spec 21.11(4)): own turn, once per turn. Everything is checked before anything is paid or changed.
// Scry may be used in one step (with `order`) or two: the first call pays and lets the player see the top cards
// (view `me.scry`), the second, with `order`, puts them back. Either way the cards are seen only after paying.
// The second step is the same for a utility card's scry, so it is also taken here.
function heroActive(c: Ctx, seat: Seat, a: Extract<Action, { t: 'heroActive' }>): RuleError | null {
  const { s, content, out } = c;
  const hero = content.heroes.get(seat.hero)!;
  const { cost, instant } = hero.active;
  if (seat.scry !== undefined) { // second step of a scry
    const bad = reorderTop(seat, Math.min(seat.scry, seat.deck.length), a.order);
    if (bad) return bad;
    delete seat.scry;
    return null;
  }
  if (seat.activeUsed) return 'active_used';
  const r = checkInstant(s, seat, instant, a);
  if (typeof r === 'string') return r;
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  seat.activeUsed = true;
  const ev = runInstant(c, seat, instant, a, r);
  pushEvent(s, out, { type: 'heroActiveUsed', players: { seat: seat.seat, hero: hero.id, instant: instant.e, n: instant.n, ...ev } });
  return null;
}

// A utility card: pays its cost, goes to the discard, then plays its instant (draw, scry or give stars). No once-per-turn limit.
function utility(c: Ctx, seat: Seat, a: Extract<Action, { t: 'utility' }>): RuleError | null {
  const { s, content, out } = c;
  const card = seat.hand.find((x) => x.iid === a.iid);
  if (!card) return 'not_in_hand';
  const def = content.cards.get(card.defId);
  if (!def || def.kind !== 'utility') return 'wrong_card_kind';
  if (seat.scry !== undefined) return 'not_allowed'; // finish the scry in progress first
  const r = checkInstant(s, seat, def.instant, a);
  if (typeof r === 'string') return r;
  const cost = costFor(def, seatPassives(s, seat.seat, content));
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  seat.discard.push(take(seat, a.iid)!);
  const ev = runInstant(c, seat, def.instant, a, r);
  pushEvent(s, out, { type: 'utilityUsed', players: { seat: seat.seat, card: card.defId, instant: def.instant.e, n: def.instant.n, ...(ev.to !== undefined ? { to: ev.to } : {}) } });
  return null;
}

// An 8-hex-digit id, redrawn until it is not taken.
function freshId(dice: Dice, taken: (id: string) => boolean): string {
  for (;;) {
    let id = '';
    for (let i = 0; i < 8; i++) id += dice.int(0, 15).toString(16);
    if (!taken(id)) return id;
  }
}

function check(c: Ctx, seat: Seat, iid: string, target: string): RuleError | null {
  const { s, content, out } = c;
  const card = seat.hand.find((x) => x.iid === iid);
  if (!card) return 'not_in_hand';
  const def = content.cards.get(card.defId);
  if (!def || def.kind !== 'check') return 'wrong_card_kind';
  const asset = s.assets.find((x) => x.id === target);
  if (!asset) return 'unknown_target';
  const cost = costFor(def, seatPassives(s, seat.seat, content));
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  seat.discard.push(take(seat, iid)!);
  const known = (s.checkKnown[target] ??= {});
  let result: { snagPower?: Range; gem?: boolean };
  if (def.reveals === 'gem') {
    known.gem = asset.gem;
    result = { gem: asset.gem };
  } else {
    known.snagPower = effectiveSnagRange(asset.snags, asset.domain, content.balance, gmPassives(s, content).snagPower(asset.domain));
    result = { snagPower: known.snagPower };
  }
  s.checkThisRotation.push(target);
  pushEvent(s, out, { type: 'checkUsed', players: { seat: seat.seat, target, result } });
  return null;
}

function resource(c: Ctx, seat: Seat, iid: string): RuleError | null {
  const { s, content, dice, out } = c;
  const card = seat.hand.find((x) => x.iid === iid);
  if (!card) return 'not_in_hand';
  const def = content.cards.get(card.defId);
  if (!def || def.kind !== 'resource' || def.side !== 'player') return 'wrong_card_kind';
  const cost = costFor(def, seatPassives(s, seat.seat, content));
  if (seat.stars < cost) return 'not_enough_stars';
  seat.stars -= cost;
  seat.discard.push(take(seat, iid)!);
  addPendingStars(seat, dice.int(def.gain[0], def.gain[1]), content.balance);
  pushEvent(s, out, { type: 'resourceUsed', players: { seat: seat.seat, card: card.defId } });
  return null;
}

function release(c: Ctx, seat: Seat, iids: string[]): RuleError | null {
  const { s, out } = c;
  if (new Set(iids).size !== iids.length || iids.some((i) => !seat.hand.some((x) => x.iid === i))) return 'not_in_hand';
  for (const iid of iids) seat.discard.push(take(seat, iid)!);
  pushEvent(s, out, { type: 'released', players: { seat: seat.seat, count: iids.length } });
  return null;
}

type TradeAction = Extract<Action, { t: 'proposeTrade' | 'acceptTrade' | 'refuseTrade' }>;

// Trades work on or off turn, but only while a player or GM turn is running.
function tradeAction(c: Ctx, actor: Actor, a: TradeAction): RuleError | null {
  const { s } = c;
  if (s.phase !== 'player_turn' && s.phase !== 'gm_turn') return 'wrong_phase';
  if (actor.kind !== 'player') return 'not_allowed';
  const me = s.seats[actor.seat];
  if (!me) return 'not_allowed';
  switch (a.t) {
    case 'proposeTrade': return proposeTrade(c, me, a.to, a.give, a.take);
    case 'acceptTrade': return acceptTrade(c, me, a.tradeId);
    case 'refuseTrade': return refuseTrade(c, me, a.tradeId);
  }
}

function proposeTrade(c: Ctx, me: Seat, to: number, give: string[], wanted: string[]): RuleError | null {
  const { s, content, dice, out } = c;
  const them = Number.isInteger(to) ? s.seats[to] : undefined;
  if (!them || to === me.seat) return 'not_allowed';
  if (give.length === 0 || wanted.length === 0) return 'not_allowed';
  if (new Set(give).size !== give.length || new Set(wanted).size !== wanted.length) return 'not_in_hand';
  if (give.some((iid) => !me.hand.some((x) => x.iid === iid))) return 'not_in_hand';
  if (wanted.some((iid) => !them.hand.some((x) => x.iid === iid))) return 'not_in_hand';
  if (me.stars < content.balance.tradeCost) return 'not_enough_stars';
  const id = freshId(dice, (x) => s.trades.some((t) => t.id === x));
  s.trades.push({ id, from: me.seat, to, give: [...give], take: [...wanted] });
  pushEvent(s, out, { type: 'tradeProposed', players: { tradeId: id, from: me.seat, to, give, take: wanted } });
  return null;
}

function acceptTrade(c: Ctx, me: Seat, tradeId: string): RuleError | null {
  const { s, content, out } = c;
  const t = s.trades.find((x) => x.id === tradeId);
  if (!t || t.to !== me.seat) return 'not_allowed';
  const from = s.seats[t.from]!;
  if (t.give.some((iid) => !from.hand.some((x) => x.iid === iid))) return 'not_in_hand';
  if (t.take.some((iid) => !me.hand.some((x) => x.iid === iid))) return 'not_in_hand';
  if (from.stars < content.balance.tradeCost) return 'not_enough_stars';
  const giving = t.give.map((iid) => take(from, iid)!);
  const taking = t.take.map((iid) => take(me, iid)!);
  me.hand.push(...giving);
  from.hand.push(...taking);
  from.stars -= content.balance.tradeCost;
  s.trades.splice(s.trades.indexOf(t), 1);
  pushEvent(s, out, { type: 'tradeAccepted', players: { tradeId, from: t.from, to: t.to, give: t.give, take: t.take } });
  return null;
}

// The recipient refuses, or the proposer withdraws; either removes the trade.
function refuseTrade(c: Ctx, me: Seat, tradeId: string): RuleError | null {
  const { s, out } = c;
  const t = s.trades.find((x) => x.id === tradeId);
  if (!t || (t.to !== me.seat && t.from !== me.seat)) return 'not_allowed';
  s.trades.splice(s.trades.indexOf(t), 1);
  const type = t.from === me.seat ? 'tradeWithdrawn' : 'tradeRefused';
  pushEvent(s, out, { type, players: { tradeId, from: t.from, to: t.to } });
  return null;
}

function endTurn(c: Ctx, seat: Seat): RuleError | null {
  const { s, content, out } = c;
  if (seat.hand.length > content.balance.handLimit + seatPassives(s, seat.seat, content).handLimit) return 'hand_over_limit';
  seat.skips = 0;
  seat.began = false;
  delete seat.scry;
  pushEvent(s, out, { type: 'turnEnded', all: { seat: seat.seat } });
  advance(s);
  if (s.phase === 'gm_turn') enterGmTurn(s, content, c.dice, out);
  return null;
}

function timeout(c: Ctx): RuleError | null {
  const { s, content, out } = c;
  const seat = s.seats[s.turnOrder[s.turnIndex]!]!;
  const b = content.balance;
  const limit = b.handLimit + seatPassives(s, seat.seat, content).handLimit;
  while (seat.hand.length > limit) seat.discard.push(seat.hand.pop()!);
  seat.skips += 1;
  seat.away = seat.skips >= b.awayAfterSkips;
  seat.began = false;
  delete seat.scry;
  pushEvent(s, out, { type: 'turnTimedOut', all: { seat: seat.seat, away: seat.away } });
  advance(s);
  if (s.phase === 'gm_turn') enterGmTurn(s, content, c.dice, out);
  return null;
}
