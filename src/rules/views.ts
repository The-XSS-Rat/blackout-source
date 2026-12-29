// Per-viewer views of a game. Every server response and WebSocket message goes through viewFor.
// Each view is built by copying allow-listed fields only, so a field added to GameState later is
// hidden from everyone until someone deliberately exposes it here (spec §8).
import type { AssetState } from './board.ts';
import type { Domain, Tier } from './types.ts';
import type { CardInstance, GameState, Mod, QueuedFix, Trade } from './state.ts';

export type Viewer = { kind: 'player'; seat: number } | { kind: 'gm' } | { kind: 'admin' };

export interface QueueRowView {
  qid: string;
  card: { defId: string; iid?: string };
  target: string;
  mods: Mod[];
  rolledBack?: boolean;
  seat?: number;
}

export interface GameView {
  phase: GameState['phase'];
  rotation: number;
  roundCap: number;
  difficulty: Tier;
  turnSeat: number | null;
  /** The rotation's seat order: public to every viewer. */
  turnOrder: number[];
  winner: GameState['winner'];
  /** `lockedIn`: domains whose good match bonus is closed on the asset (public). A concealed Red Herring snag shows players `defId: 'hidden'` until the resolution has finished. */
  assets: Array<Omit<AssetState, 'gem' | 'probe' | 'lockedIn' | 'fortify' | 'snags'> & { lockedIn: Domain[]; snags: Array<{ iid: string; defId: string; snagPower: [number, number]; domain: Domain | 'any'; remaining: number }>; gem?: boolean; probe?: boolean; check?: { snagPower?: [number, number]; gem?: boolean } }>;
  links: [string, string][];
  seats: Array<{ seat: number; hero?: string; stars?: number; away: boolean; hand?: CardInstance[]; gear?: CardInstance[] }>;
  gm: { hero: string; infra: CardInstance[] };
  /** `activeUsed`: hero active spent this turn. `scry`: the top cards of the own deck, only while a paid scry waits to be ordered. `bonusStars`: stars waiting for the seat's next turn, on top of its refill. */
  /** A New players guide game: its star refill has a floor. */
  lesson?: true;
  me?: { seat: number; began: boolean; activeUsed: boolean; bonusStars: number; scry?: CardInstance[] };
  /** The Game Master's own: has the hero active been used this turn. */
  gmActiveUsed?: boolean;
  gmHand?: CardInstance[];
  gmStars?: number;
  queue: QueueRowView[];
  trades?: Trade[];
  checkTargets?: string[];
  events: Array<{ seq: number; type: string; data: Record<string, unknown> }>;
}

const copyCard = (c: CardInstance): CardInstance => ({ iid: c.iid, defId: c.defId });

// Allow-list: probe is added in viewFor (players only); fortify is not exposed. A concealed Red Herring snag is
// a bare placeholder for the players (no card, no numbers) until the resolution has finished.
function copyAsset(a: AssetState, hideConcealed: boolean): Omit<GameView['assets'][number], 'gem' | 'probe' | 'check'> {
  return {
    id: a.id, name: a.name, zone: a.zone, domain: a.domain,
    baseHp: a.baseHp, maxHp: a.maxHp, hp: a.hp, restored: a.restored,
    lockedIn: [...a.lockedIn],
    snags: a.snags.map((d) => (hideConcealed && d.concealed
      ? { iid: d.iid, defId: 'hidden', snagPower: [0, 0] as [number, number], domain: 'any' as const, remaining: 0 }
      : { iid: d.iid, defId: d.defId, snagPower: [d.snagPower[0], d.snagPower[1]] as [number, number], domain: d.domain, remaining: d.remaining })),
  };
}

// Mods the viewer may see: players their own and teammates' (all), the GM only its own counters
// until the end reveal, the admin counters only (a mod's source is hidden from everyone who is not a player).
const copyMods = (mods: Mod[], all: boolean): Mod[] => mods.filter((m) => all || m.src === 'counter').map((m) => ({ ...m }));

function queueRow(q: QueuedFix, withSeat: boolean, withIid: boolean, allMods: boolean): QueueRowView {
  const row: QueueRowView = {
    qid: q.qid,
    card: withIid ? { defId: q.card.defId, iid: q.card.iid } : { defId: q.card.defId },
    target: q.target,
    mods: copyMods(q.mods, allMods),
  };
  if (q.rolledBack) row.rolledBack = true; // public: the fixRolledBack event says so too
  if (withSeat) row.seat = q.seat;
  return row;
}

// Which event parts a viewer may read. An event with no parts at all is a public marker.
function partsFor(v: Viewer, ended: boolean): { parts: Array<'all' | 'players' | 'gm'>; publicMarkers: boolean } {
  if (v.kind === 'player') return { parts: ['all', 'players'], publicMarkers: true };
  if (v.kind === 'gm' && ended) return { parts: ['all', 'players', 'gm'], publicMarkers: false };
  return { parts: ['all', 'gm'], publicMarkers: false };
}

// Events whose `gm` part is the Game Master's private knowledge of a hidden player fact: not even the admin gets it
// (Blind Spot's `found` says whether a probe existed; the admin may not learn probes either).
const GM_ONLY_FOR_GM: ReadonlySet<string> = new Set(['blindSpotUsed']);

// The viewer's filtered events, numbered by position in the viewer's own list, from position
// `fromPosition` (0-based count of that viewer's events already seen) on. This is the only safe
// way to send events as they happen; Outcome.events are raw. Same rules as viewFor.
export function eventsForViewer(s: GameState, v: Viewer, fromPosition = 0): GameView['events'] {
  if (v.kind === 'player' && !s.seats[v.seat]) throw new Error('unknown_seat');
  const { parts, publicMarkers } = partsFor(v, s.phase === 'ended');
  const out: GameView['events'] = [];
  for (const e of s.events) {
    const ev: { all?: object; players?: object; gm?: object } = e;
    const hasAny = ev.all !== undefined || ev.players !== undefined || ev.gm !== undefined;
    const data: Record<string, unknown> = {};
    let used = false;
    for (const p of parts) {
      if (p === 'gm' && v.kind === 'admin' && GM_ONLY_FOR_GM.has(e.type)) continue;
      const part = ev[p];
      if (part !== undefined) { Object.assign(data, structuredClone(part)); used = true; }
    }
    // Partless events are public markers for players only; GM and admin default to deny.
    if (used || (!hasAny && publicMarkers)) out.push({ seq: out.length + 1, type: e.type, data });
  }
  return out.slice(Math.max(0, fromPosition));
}

export function viewFor(s: GameState, v: Viewer): GameView {
  if (v.kind === 'player' && !s.seats[v.seat]) throw new Error('unknown_seat');
  const ended = s.phase === 'ended';
  const isPlayer = v.kind === 'player';
  const isGm = v.kind === 'gm';
  const showGem = isGm || v.kind === 'admin' || ended;
  const showHands = isPlayer || (isGm && ended);

  const assets: GameView['assets'] = s.assets.map((a) => {
    const out: GameView['assets'][number] = copyAsset(a, isPlayer && !ended);
    if (showGem) out.gem = a.gem;
    // A probe is players-only (like heroes and gear): the GM learns of it only at the end reveal, never the admin.
    if (showHands && a.probe) out.probe = true;
    if (isPlayer) {
      const r = s.checkKnown[a.id];
      if (r) {
        const check: { snagPower?: [number, number]; gem?: boolean } = {};
        if (r.snagPower) check.snagPower = [r.snagPower[0], r.snagPower[1]];
        if (r.gem !== undefined) check.gem = r.gem;
        out.check = check;
      }
    }
    return out;
  });

  const seats: GameView['seats'] = s.seats.map((x) => {
    const out: GameView['seats'][number] = { seat: x.seat, away: x.away };
    // A seat's stars drop when it queues or trades, so the GM only sees them at the end.
    if (!isGm || ended) out.stars = x.stars;
    // Players' heroes follow the hands: players always, the GM only after the end, never the admin.
    if (showHands) out.hero = x.hero;
    if (showHands) out.hand = x.hand.map(copyCard);
    // Equipped gear is hidden from the GM like the hero and hand (players, and the GM after the end).
    if (showHands) out.gear = x.gear.map(copyCard);
    return out;
  });

  // Queue: players and admins see who queued; the GM only sees it during its own turn, in its shuffled order.
  let queue: QueueRowView[];
  if (isPlayer) {
    queue = s.queue.map((q) => queueRow(q, true, true, true));
  } else if (v.kind === 'admin') {
    queue = s.queue.map((q) => queueRow(q, true, false, false));
  } else if (s.phase === 'gm_turn' || ended) {
    const byId = new Map(s.queue.map((q) => [q.qid, q] as const));
    const ordered: QueuedFix[] = [];
    for (const id of s.gmQueueOrder) { const q = byId.get(id); if (q) { ordered.push(q); byId.delete(id); } }
    ordered.push(...byId.values());
    queue = ordered.map((q) => queueRow(q, ended, ended, ended));
  } else {
    queue = [];
  }

  const view: GameView = {
    phase: s.phase,
    rotation: s.rotation,
    roundCap: s.config.roundCap,
    difficulty: s.config.difficulty,
    turnOrder: [...s.turnOrder],
    turnSeat: s.phase === 'player_turn' ? (s.turnOrder[s.turnIndex] ?? null) : null,
    winner: s.winner,
    assets,
    links: s.links.map(([a, b]) => [a, b]),
    seats,
    gm: { hero: s.gm.hero, infra: s.gm.infra.map(copyCard) }, // the GM's hero and installed infrastructure are public
    queue,
    events: eventsForViewer(s, v),
  };
  if (isPlayer) {
    const me = s.seats[v.seat]!;
    view.me = { seat: v.seat, began: me.began, activeUsed: me.activeUsed, bonusStars: me.pendingStars };
    if (s.config.tutorial) view.lesson = true;
    if (me.scry !== undefined) view.me.scry = me.deck.slice(0, me.scry).map(copyCard);
    view.trades = s.trades.map((t) => ({ id: t.id, from: t.from, to: t.to, give: [...t.give], take: [...t.take] }));
  }
  if (!isPlayer && s.phase === 'gm_turn') view.checkTargets = [...new Set(s.checkThisRotation)].sort();
  if (isPlayer && ended) view.gmHand = s.gm.hand.map(copyCard);
  if (isGm) {
    view.gmHand = s.gm.hand.map(copyCard);
    view.gmStars = s.gm.stars;
    view.gmActiveUsed = s.gm.activeUsed;
  }
  return view;
}
