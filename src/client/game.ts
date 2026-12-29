// The game screen: state comes only from server messages (view, events, chat). The client never computes outcomes;
// the only calculation is the odds shown on targets, which is the engine's own previewFix.
//
// Layout: a HUD (round, turn order, stars), the network map, a side panel (feed, team, chat, recipes) and a dock
// with one hint line, one big action button and the hand. Play is: tap a card, tap a glowing target.
import { h } from './dom.ts';
import type { Child } from './dom.ts';
import { api, errText } from './api.ts';
import { content } from './content.ts';
import { cardFace, effectText, gearTitle, heroCard, range, verb, ZONE_LABEL } from './cards.ts';
import { slotAction, slotKind, slotNews, slotsFull, SLOT_VERB } from './gear.ts';
import type { SlotKind } from './gear.ts';
import { powerNews, powerState, utilityNews } from './power.ts';
import { firedTags, probeNews, gmToolNews, isHop, oddsSetup } from './keywords.ts';
import { networkSvg } from './boardsvg.ts';
import { icon, DOMAIN_ICON, KIND_ICON } from './icons.ts';
import type { IconName } from './icons.ts';
import { inviteForm, toast } from './ui.ts';
import { claudeReady } from './claude.ts';
import { previewFix } from '../rules/combat.ts';
import { reachable } from '../rules/board.ts';
import { colourOf } from '../rules/types.ts';
import { costFor, nextTurnStars, passivesOf } from '../rules/effects.ts';
import type { Mod, CardInstance } from '../rules/state.ts';
import type { FixDef, CardDef } from '../rules/types.ts';
import type { GameView } from '../rules/views.ts';

type Ev = GameView['events'][number];
interface Chat { callsign: string; body: string; at: string | number }
interface Quiz { questionId: string; text: string; options: string[]; until: number; feedback?: { correct: boolean; rightChoice: number; explanation: string; picked: number } }
interface Sel { kind: 'fix' | 'check' | 'utility' | 'resource' | 'snag' | 'repair' | 'counter' | 'rollback' | 'blindSpot' | 'gmResource' | SlotKind; iid: string }
type Tab = 'feed' | 'team' | 'chat' | 'book';
interface Ui {
  sel: Sel | null; quiz: Quiz | null; busy: boolean; error: string | null; tab: Tab; unread: number;
  trade: { to: number | null; take: string | null }; chatDraft: string; flipped: Set<string>;
  /** Results to show in the overlay, and how many resolution events were already seen. */
  overlay: Ev[] | null; overlayShown: boolean; seenResults: number | null;
  flash: { hit: Set<string>; missed: Set<string>; until: number };
  settingsOpen: boolean;
  /** Gear events already seen (null until the first load), and a gear card waiting for the player to pick what it replaces. */
  seenGear: number | null; replace: { kind: SlotKind; iid: string } | null;
  /** A hero power waiting for its target (one of the player's queued fixes, a teammate, or an asset), and a scry being ordered. */
  power: 'qid' | 'seat' | 'asset' | null; scryOrder: string[];
}
export interface Table {
  seatNames: Record<string, string>; gmName: string; bots: number[]; gmBot: boolean; hostSeat: number | null;
  table: { type: string; maxSeats: number; turnMinutes: number; gmMode: string; botSkill: string; autopilot: boolean; quiz: boolean; botDelay: number; claudeGm: boolean; claudePlayers: boolean; gmStarter: boolean } | null;
}
interface Game { id: string; view: GameView | null; names: Table; log: Ev[]; chat: Chat[]; ui: Ui; ws: WebSocket | null; closed: boolean; notFound: boolean; poll: number | undefined }
type WireView = Omit<GameView, 'events'> & { events?: Ev[] };

let G: Game | null = null;
let rerender: () => void = () => {};
let myRoles: string[] = [];
export const setRerender = (f: () => void): void => { rerender = f; };
export const setRoles = (r: string[]): void => { myRoles = r; };

/** What the New players guide may see of the screen: the player's own view, the event log, and what is selected. Nothing the player cannot see. */
export interface CoachSnap {
  gameId: string; view: GameView; log: GameView['events']; sel: { kind: string; defId: string } | null; quiz: boolean; rerender: () => void;
}
let coachHook: ((root: HTMLElement, snap: CoachSnap) => void) | null = null;
/** The guide subscribes once; it is called on every render of a game screen, after the screen is built (it adds its panel and highlights). */
export const setCoach = (f: (root: HTMLElement, snap: CoachSnap) => void): void => { coachHook = f; };

const fresh = (): Ui => ({
  sel: null, quiz: null, busy: false, error: null, tab: 'feed', unread: 0, trade: { to: null, take: null }, chatDraft: '', flipped: new Set(),
  overlay: null, overlayShown: false, seenResults: null, flash: { hit: new Set(), missed: new Set(), until: 0 }, settingsOpen: false, seenGear: null, replace: null, power: null, scryOrder: [],
});
const emptyTable = (): Table => ({ seatNames: {}, gmName: '', bots: [], gmBot: false, hostSeat: null, table: null });

// ---------- connection ----------
export function openGame(id: string): void {
  closeGame();
  const g: Game = { id, view: null, names: emptyTable(), log: [], chat: [], ui: fresh(), ws: null, closed: false, notFound: false, poll: undefined };
  G = g;
  void load(g);
  connect(g);
  g.poll = window.setInterval(() => { if (!g.ws || g.ws.readyState !== WebSocket.OPEN) void load(g); }, 15_000);
}

export function closeGame(): void {
  if (!G) return;
  G.closed = true;
  window.clearInterval(G.poll);
  G.ws?.close();
  G = null;
}

async function load(g: Game): Promise<void> {
  const r = await api<{ view: GameView; chatTail?: Chat[] } & Partial<Table>>('GET', `/api/games/${g.id}`);
  if (g !== G) return;
  if (!r.ok) { if (r.status === 404 || r.status === 403) { g.notFound = true; rerender(); } return; }
  if (r.data.chatTail && g.chat.length === 0) g.chat = [...r.data.chatTail];
  applyNames(g, r.data);
  applyView(g, r.data.view);
}

function applyNames(g: Game, m: Partial<Table>): void {
  if (!m.seatNames || typeof m.seatNames !== 'object') return;
  g.names = {
    seatNames: m.seatNames, gmName: typeof m.gmName === 'string' ? m.gmName : g.names.gmName,
    bots: Array.isArray(m.bots) ? m.bots : [], gmBot: m.gmBot === true, hostSeat: typeof m.hostSeat === 'number' ? m.hostSeat : null,
    table: m.table ?? null,
  };
}

function connect(g: Game): void {
  if (g.closed) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  g.ws = ws;
  ws.addEventListener('open', () => ws.send(JSON.stringify({ t: 'sub', gameId: g.id, cursor: g.log.length })));
  ws.addEventListener('message', (m) => {
    let msg: { t?: string; view?: WireView; from?: number; reset?: boolean; events?: Ev[]; callsign?: string; body?: string; at?: string | number } & Partial<Table>;
    try { msg = JSON.parse(String(m.data)); } catch { return; }
    if (g !== G) return;
    if (msg.t === 'view' && msg.view) { applyNames(g, msg); applyView(g, msg.view); }
    else if (msg.t === 'events' && Array.isArray(msg.events)) {
      if (msg.reset) { g.log = [...msg.events]; noticeResults(g); noticeGear(g); rerender(); return; }
      const from = typeof msg.from === 'number' ? msg.from : g.log.length;
      g.log.splice(from, g.log.length, ...msg.events);
      noticeResults(g); noticeGear(g);
      rerender();
    } else if (msg.t === 'chat' && typeof msg.body === 'string') {
      g.chat.push({ callsign: String(msg.callsign ?? '?'), body: msg.body, at: msg.at ?? Date.now() });
      if (g.chat.length > 200) g.chat.shift();
      if (g.ui.tab !== 'chat') g.ui.unread++;
      rerender();
    }
  });
  ws.addEventListener('close', (e) => {
    if (g.closed || g !== G) return;
    if (e.code === 4001) { location.reload(); return; }
    if (e.code === 4403) { g.notFound = true; rerender(); return; }
    window.setTimeout(() => connect(g), 2000);
  });
}

function applyView(g: Game, v: WireView): void {
  const prev = g.view;
  g.view = { ...v, events: [] };
  const evs = v.events ?? [];
  if (evs.length > 0 && evs.length >= g.log.length) { g.log = [...evs]; noticeResults(g); noticeGear(g); }
  if (!prev) noticeGear(g);
  if (prev && v.me) {
    if (v.turnSeat === v.me.seat && prev.turnSeat !== v.me.seat) toast('Your turn');
    else if (v.turnSeat !== null && v.turnSeat !== prev.turnSeat && upNext(v) === v.me.seat) toast("You're up next");
  }
  // Opening the game while marked away brings the seat back (spec 3.3: skipped until they open the game again).
  if (!prev && v.me && v.seats[v.me.seat]?.away && (v.phase === 'player_turn' || v.phase === 'gm_turn' || v.phase === 'paused')) window.setTimeout(() => { void post('/back'); }, 0);
  if (prev && !v.me && prev.phase !== 'gm_turn' && v.phase === 'gm_turn' && !g.names.gmBot) toast('Your turn as Game Master');
  if (g.ui.sel && !handOf(g.view).some((c) => c.iid === g.ui.sel!.iid)) g.ui.sel = null;
  if (g.ui.power && !(v.me ? v.phase === 'player_turn' && v.turnSeat === v.me.seat : v.phase === 'gm_turn')) g.ui.power = null;
  rerender();
}

function upNext(v: WireView): number | null {
  if (v.turnSeat === null) return null;
  const i = v.turnOrder.indexOf(v.turnSeat);
  return i < 0 ? null : v.turnOrder[i + 1] ?? null;
}

const isResult = (e: Ev): boolean => e.type === 'fixResolved' || e.type === 'fixCancelled';

/** New resolution results since the last look: show them in the overlay and flash the assets on the map. */
function noticeResults(g: Game): void {
  const all = g.log.filter(isResult);
  if (g.ui.seenResults === null) { g.ui.seenResults = all.length; return; } // first load: history is not news
  if (all.length <= g.ui.seenResults) { g.ui.seenResults = all.length; return; }
  const fresh = all.slice(g.ui.seenResults);
  g.ui.seenResults = all.length;
  g.ui.overlay = fresh;
  g.ui.overlayShown = false;
  const hit = new Set<string>(), missed = new Set<string>();
  for (const e of fresh) {
    const d = e.data as { target: string; hit?: boolean };
    if (e.type === 'fixResolved' && d.hit) hit.add(d.target); else missed.add(d.target);
  }
  g.ui.flash = { hit, missed, until: Date.now() + 4000 };
  window.setTimeout(() => { if (G === g) rerender(); }, 4100);
}

const NEWS = new Set(['gearEquipped', 'infraInstalled', 'heroActiveUsed', 'utilityUsed', 'gmHeroActiveUsed', 'probePlaced', 'fixRolledBack', 'fixFrozen', 'blindSpotUsed', 'redHerringRevealed']);

/** A toast for each gear, infrastructure or hero-power event that arrived since the last look (history on first load is not news). */
function noticeGear(g: Game): void {
  const all = g.log.filter((e) => NEWS.has(e.type));
  const seen = g.ui.seenGear;
  g.ui.seenGear = all.length;
  if (seen === null || all.length <= seen) return;
  for (const e of all.slice(seen)) {
    const d = e.data as { seat?: number; card: string; hero?: string; instant?: string; n?: number; asset?: string; to?: number; target?: string; qid?: string; found?: boolean };
    if (e.type === 'fixRolledBack' || e.type === 'fixFrozen' || e.type === 'blindSpotUsed' || e.type === 'redHerringRevealed') {
      const card = e.type === 'fixRolledBack' ? (g.view && d.qid ? queuedCard(g.view, d.qid) : '') : d.card ?? '';
      const text = gmToolNews(e.type, d, { asset: g.view && d.target ? assetName(g.view, d.target) : d.target ?? 'an asset', card: card ? nameOf(card) : '' });
      if (text) toast(text);
      continue;
    }
    if (e.type === 'probePlaced') {
      toast(probeNews(d.seat !== undefined ? callsign(d.seat) : '', g.view && d.target ? assetName(g.view, d.target) : d.target ?? 'an asset', content.balance.probeFixPower));
      continue;
    }
    const text = e.type === 'heroActiveUsed' || e.type === 'gmHeroActiveUsed'
      ? powerNews(e.type, d.seat !== undefined ? callsign(d.seat) : '', content.heroes.get(d.hero ?? ''), { ...(d.asset ? { asset: g.view ? assetName(g.view, d.asset) : d.asset } : {}), ...(d.to !== undefined ? { to: callsign(d.to) } : {}) })
      : e.type === 'utilityUsed'
        ? utilityNews(d.seat !== undefined ? callsign(d.seat) : '', nameOf(d.card), d.instant, d.n, d.to !== undefined ? callsign(d.to) : undefined)
        : slotNews(e.type, d.seat !== undefined ? callsign(d.seat) : '', nameOf(d.card));
    if (text) toast(text);
  }
}

// ---------- actions ----------
async function act(action: Record<string, unknown>): Promise<boolean> {
  const g = G;
  if (!g || g.ui.busy) return false;
  g.ui.busy = true; g.ui.error = null;
  rerender();
  const r = await api<{ view: GameView }>('POST', `/api/games/${g.id}/actions`, { key: crypto.randomUUID(), action });
  if (g !== G) return false;
  g.ui.busy = false;
  if (!r.ok) { g.ui.error = errText(r.error); toast(g.ui.error, 'error'); rerender(); return false; }
  g.ui.sel = null; g.ui.trade = { to: null, take: null }; g.ui.power = null; g.ui.scryOrder = [];
  applyView(g, r.data.view);
  return true;
}

async function post(path: string, body: unknown = {}): Promise<boolean> {
  const g = G;
  if (!g) return false;
  const r = await api('POST', `/api/games/${g.id}${path}`, body);
  if (!r.ok) { toast(errText(r.error), 'error'); return false; }
  await load(g);
  return true;
}

async function beginTurn(): Promise<void> {
  const g = G;
  if (!g || g.ui.busy) return;
  g.ui.busy = true;
  rerender();
  const r = await api<{ question: null; view: GameView } | { questionId: string; text: string; options: string[] }>('POST', `/api/games/${g.id}/quiz`, {});
  if (g !== G) return;
  g.ui.busy = false;
  if (!r.ok) { toast(errText(r.error), 'error'); rerender(); return; }
  if ('questionId' in r.data) g.ui.quiz = { questionId: r.data.questionId, text: r.data.text, options: r.data.options, until: Date.now() + 90_000 };
  else applyView(g, r.data.view);
  rerender();
}

async function answerQuiz(choice: number): Promise<void> {
  const g = G;
  const q = g?.ui.quiz;
  if (!g || !q || q.feedback || g.ui.busy) return;
  g.ui.busy = true;
  const r = await api<{ correct: boolean; rightChoice: number; explanation: string; view: GameView }>('POST', `/api/games/${g.id}/quiz/answer`, { questionId: q.questionId, choice });
  if (g !== G) return;
  g.ui.busy = false;
  if (!r.ok) { toast(errText(r.error), 'error'); g.ui.quiz = null; rerender(); return; }
  q.feedback = { correct: r.data.correct, rightChoice: r.data.rightChoice, explanation: r.data.explanation, picked: choice };
  applyView(g, r.data.view);
}

// ---------- helpers ----------
const def = (defId: string): CardDef | undefined => content.cards.get(defId);
const nameOf = (defId: string): string => def(defId)?.name ?? defId;
/** The printed card of a queued fix: from the queue while it is there (the GM, the players), else from the queueing event (players only). */
const queuedCard = (v: GameView, qid: string): string =>
  v.queue.find((q) => q.qid === qid)?.card.defId ?? ((v.events.find((e) => e.type === 'fixQueued' && (e.data as { qid?: string }).qid === qid)?.data as { card?: string } | undefined)?.card ?? '');
const heroName = (id: string | undefined): string => (id ? content.heroes.get(id)?.name ?? id : 'Unknown');
const assetName = (v: GameView, id: string): string => v.assets.find((a) => a.id === id)?.name ?? id;
const callsign = (seat: number): string => G?.names.seatNames[String(seat)] ?? `Seat ${seat + 1}`;
const isBot = (seat: number): boolean => G?.names.bots.includes(seat) ?? false;
const claudeSeat = (seat: number): boolean => isBot(seat) && G?.names.table?.claudePlayers === true;
const claudeGmOn = (g: Game): boolean => g.names.table?.claudeGm === true && (g.names.gmBot || g.names.table.gmMode !== 'manual');
const handOf = (v: GameView): CardInstance[] => v.me ? v.seats[v.me.seat]?.hand ?? [] : v.gmHand ?? [];
const gmLabel = (): string => G?.names.gmBot ? `${G.names.gmName} (bot)` : G?.names.gmName || 'Game Master';

/** Can this viewer run the table (bots, settings, start)? The GM, the seated creator of a bot-GM game, or an admin. */
function canManage(g: Game, v: GameView): boolean {
  if (!v.me) return true;
  return g.names.hostSeat === v.me.seat || myRoles.includes('admin');
}

function avatar(name: string, opts: { bot?: boolean; gm?: boolean; claude?: boolean; cls?: string } = {}): HTMLElement {
  const initials = name.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  let hue = 0;
  for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return h('span', { class: `avatar ${opts.cls ?? ''}`, style: `--hue:${hue}` },
    opts.gm ? icon('master', { size: 16 }) : initials,
    opts.claude ? h('span', { class: 'bot-tag claude', title: 'Claude plays this seat' }, icon('sparkle', { size: 11 }))
      : opts.bot ? h('span', { class: 'bot-tag', title: 'Bot' }, icon('bot', { size: 11 })) : null);
}

export function describe(v: GameView, e: Ev): { text: string; cls: string; ic: IconName } | null {
  const d = e.data as Record<string, any>;
  const n = (x: number): string => callsign(Number(x));
  switch (e.type) {
    case 'joined': return { text: `${n(d.seat)} joined`, cls: 'info', ic: 'plus' };
    case 'left': return { text: 'A bot left the table', cls: 'info', ic: 'minus' };
    case 'started': return { text: `Game on: ${d.players} players`, cls: 'info', ic: 'play' };
    case 'turnBegan': return { text: `${n(d.seat)} drew ${d.drew ?? ''}`.trim(), cls: 'info', ic: 'layers' };
    case 'turnEnded': return { text: `${n(d.seat)} ended their turn`, cls: 'dim', ic: 'check' };
    case 'turnTimedOut': return { text: `${n(d.seat)} ran out of time${d.away ? ' (away)' : ''}`, cls: 'warn', ic: 'clock' };
    case 'seatBack': return { text: `${n(d.seat)} is back`, cls: 'info', ic: 'user' };
    case 'fixQueued': return { text: `${n(d.seat)}: ${nameOf(d.card)} → ${assetName(v, d.target)}`, cls: 'fix', ic: 'wrench' };
    case 'checkUsed': return { text: `${n(d.seat)} diagnosed ${assetName(v, d.target)}: ${d.result?.snagPower ? `SNAG ${range(d.result.snagPower)}` : d.result?.gem ? 'the Gem is here!' : 'no Gem'}`, cls: d.result?.gem ? 'gold' : 'info', ic: 'eye' };
    case 'utilityUsed': return { text: utilityNews(n(d.seat), nameOf(d.card), d.instant, d.n, d.to !== undefined ? n(d.to) : undefined), cls: 'info', ic: 'sparkle' };
    case 'resourceUsed': return { text: `${n(d.seat)} invested (${nameOf(d.card)})`, cls: 'info', ic: 'star' };
    case 'gearEquipped': return { text: `${n(d.seat)} equipped ${nameOf(d.card)}`, cls: 'info', ic: 'gear' };
    case 'probePlaced': return { text: probeNews(n(d.seat), assetName(v, d.target), content.balance.probeFixPower), cls: 'info', ic: 'pulse' };
    case 'infraInstalled': return { text: `New root cause: ${nameOf(d.card)}`, cls: 'gm', ic: 'server' };
    case 'heroActiveUsed': return { text: powerNews(e.type, n(d.seat), content.heroes.get(d.hero), { ...(d.to !== undefined ? { to: n(d.to) } : {}) }) ?? '', cls: 'info', ic: 'bolt' };
    case 'gmHeroActiveUsed': return { text: powerNews(e.type, '', content.heroes.get(d.hero), { ...(d.asset ? { asset: assetName(v, d.asset) } : {}) }) ?? '', cls: 'gm', ic: 'bolt' };
    case 'combined': return { text: `${n(d.seat)} built ${nameOf(d.result)}`, cls: 'gold', ic: 'bolt' };
    case 'released': return { text: `${n(d.seat)} discarded ${d.count}`, cls: 'dim', ic: 'x' };
    case 'tradeProposed': return { text: `${n(d.from)} offered ${n(d.to)} a swap`, cls: 'info', ic: 'swap' };
    case 'tradeAccepted': return { text: `${n(d.to)} accepted ${n(d.from)}'s swap`, cls: 'info', ic: 'swap' };
    case 'tradeRefused': return { text: `${n(d.to)} refused a swap`, cls: 'dim', ic: 'swap' };
    case 'tradeWithdrawn': return { text: `${n(d.from)} withdrew a swap`, cls: 'dim', ic: 'swap' };
    case 'gmTurnBegan': return { text: `Round ${d.rotation}: Game Master's move`, cls: 'gm', ic: 'master' };
    case 'snagPlaced': return { text: d.card === 'hidden' ? `A hidden snag appeared on ${assetName(v, d.target)}` : `Snag on ${assetName(v, d.target)} (${nameOf(d.card)})`, cls: 'gm', ic: 'warn' };
    case 'redHerringRevealed': return { text: `The hidden snag on ${assetName(v, d.target)} was a red herring (${nameOf(d.card)})`, cls: 'gm', ic: 'warn' };
    case 'fixRolledBack': return { text: `A fix was rolled back${d.qid ? ` (${(queuedCard(v, d.qid) ? nameOf(queuedCard(v, d.qid)) : 'one')})` : ''}`, cls: 'gm', ic: 'x' };
    case 'fixFrozen': return { text: `A change freeze cancelled ${nameOf(d.card)}: no refund`, cls: 'gm', ic: 'lock' };
    case 'blindSpotUsed': return { text: `The GM looked for a probe on ${assetName(v, d.target)}${d.found === undefined ? '' : d.found ? ': found one' : ': found nothing'}`, cls: 'gm', ic: 'eye' };
    case 'fixCountered': return { text: `A fix was set back (${nameOf(d.card)})`, cls: 'gm', ic: 'clock' };
    case 'assetRepaired': return { text: `Faults came back on ${assetName(v, d.target)}`, cls: 'gm', ic: 'undo' };
    case 'gmResourceUsed': return { text: 'The GM invested for next turn', cls: 'gm', ic: 'star' };
    case 'gmCombined': return { text: `The GM built ${nameOf(d.result)}`, cls: 'gm', ic: 'bolt' };
    case 'gmReleased': return { text: `The GM discarded ${d.count}`, cls: 'dim', ic: 'x' };
    case 'gmTurnEnded': return { text: 'The GM ended their turn', cls: 'dim', ic: 'check' };
    case 'gmTimedOut': return { text: 'The GM ran out of time', cls: 'warn', ic: 'clock' };
    case 'paused': return { text: 'Paused: everyone is away', cls: 'warn', ic: 'clock' };
    case 'resumed': return { text: 'The game resumed', cls: 'info', ic: 'play' };
    case 'gameEnded': return { text: d.winner === 'players' ? 'The players won!' : d.winner === 'gm' ? 'The Game Master won!' : d.reason === 'cards_changed' ? 'The cards were updated, so this game was closed' : 'The game ended', cls: 'end', ic: 'trophy' };
    default: return null;
  }
}

function resultRow(v: GameView, e: Ev, animate: boolean, i = 0): HTMLElement | null {
  const d = e.data as Record<string, any>;
  if (e.type === 'fixCancelled') {
    return h('li', { class: `result cancelled ${animate ? 'anim' : ''}`, testid: 'result', style: `--i:${i}` },
      h('span', { class: 'r-ic' }, icon('x', { size: 16 })),
      h('span', { class: 'r-main' }, h('b', null, nameOf(d.card)), ' → ', assetName(v, d.target)),
      h('span', { class: 'stamp void' }, 'cancelled'));
  }
  if (e.type !== 'fixResolved') return null;
  const r = d.rolls as { bonus: number; fixPower: number; snagPower: number; d100: number };
  const who = typeof d.seat === 'number' ? callsign(d.seat) : null;
  const card = def(d.card);
  const row = h('li', { class: `result ${d.hit ? 'hit' : 'miss'} ${animate ? 'anim' : ''}`, testid: 'result', style: `--i:${i}`, title: String(d.why) },
    h('span', { class: `r-ic c-${card && 'domain' in card ? card.domain : 'any'}` }, icon(card ? KIND_ICON[card.kind] ?? 'wrench' : 'wrench', { size: 16 })),
    h('span', { class: 'r-main' }, who ? h('span', { class: 'r-who' }, who) : null, h('b', null, nameOf(d.card)), ' → ', assetName(v, d.target)),
    h('span', { class: `stamp ${d.hit ? 'hit' : 'miss'}` }, d.hit ? `FIXED −${d.damage}` : 'NO FIX'),
    d.crit ? h('span', { class: 'tag crit' }, 'CRIT') : null, d.goodMatch ? h('span', { class: 'tag goodMatch' }, 'GOOD MATCH') : null,
    firedTags(d.fired, d.mods, d.rolledBack).map((k) => h('span', { class: `tag kw-tag ${k.k}`, testid: `fired-${k.k}`, title: k.text }, k.label)),
    h('details', { class: 'r-more' }, h('summary', null, 'why?'),
      h('div', { class: 'dice' }, icon('dice', { size: 13 }), ` ${d.hitChance}% to work · rolled ${r.d100}`),
      h('div', { class: 'why' }, String(d.why))));
  return row;
}

// ---------- the screen ----------
export function gameScreen(): HTMLElement {
  const g = G;
  if (!g) return h('div');
  if (g.notFound) return h('main', { class: 'wrap' }, h('p', { class: 'error' }, errText('not_found')), h('a', { href: '/', 'data-nav': true }, 'Back to your games'));
  const v = g.view;
  if (!v) return h('main', { class: 'wrap loading' }, h('div', { class: 'spinner' }), h('p', null, 'Loading the game…'));
  const isGm = !v.me;
  const root = h('main', { class: `game ${isGm ? 'as-gm' : 'as-player'}`, testid: isGm ? 'gm-view' : 'player-view', 'data-phase': v.phase });
  root.append(hud(g, v, isGm));
  if (v.phase === 'lobby') root.append(lobby(g, v, isGm));
  else {
    if (v.phase === 'ended') root.append(endScreen(g, v, isGm));
    root.append(table(g, v, isGm));
  }
  const rm = replaceModal(g, v);
  if (rm) root.append(rm);
  const sm = scryModal(g, v);
  if (sm) root.append(sm);
  if (g.ui.quiz) root.append(quizModal(g.ui.quiz));
  else if (g.ui.overlay && v.phase !== 'lobby' && v.phase !== 'ended') root.append(resultsOverlay(g, v));
  if (coachHook && v.me) {
    const selCard = g.ui.sel ? handOf(v).find((c) => c.iid === g.ui.sel!.iid) : undefined;
    coachHook(root, { gameId: g.id, view: v, log: g.log, sel: g.ui.sel && selCard ? { kind: g.ui.sel.kind, defId: selCard.defId } : null, quiz: g.ui.quiz !== null, rerender });
  }
  return root;
}

function bannerText(g: Game, v: GameView, isGm: boolean): { text: string; mine: boolean } {
  if (v.phase === 'lobby') return { text: 'Waiting to start', mine: false };
  if (v.phase === 'ended') return { text: v.winner === 'players' ? 'Players win' : v.winner === 'gm' ? 'Game Master wins' : 'Game over', mine: false };
  if (v.phase === 'paused') return { text: 'Paused', mine: false };
  if (v.phase === 'gm_turn') return isGm ? { text: 'Your turn as Game Master', mine: true } : { text: `${gmLabel()} is making it worse`, mine: false };
  if (isGm) return { text: v.turnSeat !== null ? `${callsign(v.turnSeat)} is repairing` : 'Players are repairing', mine: false };
  if (v.turnSeat === v.me!.seat) return { text: 'Your turn', mine: true };
  return { text: `${callsign(v.turnSeat ?? 0)}'s turn`, mine: false };
}

function hud(g: Game, v: GameView, isGm: boolean): HTMLElement {
  const b = bannerText(g, v, isGm);
  const me = v.me ? v.seats[v.me.seat] : undefined;
  const rounds = v.roundCap > 0 && v.phase !== 'lobby'
    ? h('div', { class: 'rounds', title: `Round ${v.rotation} of ${v.roundCap}` },
      h('span', { class: 'rounds-label' }, `Round ${v.rotation}/${v.roundCap}`),
      h('span', { class: 'dots' }, Array.from({ length: Math.min(v.roundCap, 15) }, (_, i) => h('i', { class: i + 1 < v.rotation ? 'done' : i + 1 === v.rotation ? 'now' : '' }))))
    : null;
  return h('header', { class: 'hud' },
    h('a', { href: '/', 'data-nav': true, class: 'icon-btn', title: 'Your games', 'aria-label': 'Back to your games' }, icon('arrowLeft', { size: 20 })),
    h('strong', { testid: 'turn-banner', class: `banner ${b.mine ? 'mine' : ''}` }, b.text),
    rounds,
    turnStrip(g, v),
    h('span', { class: 'grow' }),
    me ? h('span', { class: 'stars big', testid: 'stars', title: `Your stars: spend them to play cards. Your next turn starts with ${nextTurnStars(v, content)}; unspent stars do not carry over.` }, icon('star', { size: 18 }), String(me.stars ?? 0)) : null,
    isGm && v.gmStars !== undefined ? h('span', { class: 'stars big', testid: 'gm-stars', title: 'Your budget this turn' }, icon('star', { size: 18 }), String(v.gmStars)) : null);
}

function turnStrip(g: Game, v: GameView): HTMLElement | null {
  if (v.turnOrder.length === 0 || v.phase === 'lobby' || v.phase === 'ended') return null;
  const me = v.me?.seat;
  return h('ol', { class: 'order', testid: 'turn-order', 'aria-label': 'Turn order' },
    v.turnOrder.map((seat) => h('li', {
      testid: 'turn-order-seat', class: `${seat === v.turnSeat ? 'now' : ''} ${seat === me ? 'me' : ''} ${v.seats[seat]?.away ? 'away' : ''}`, 'data-seat': seat, title: callsign(seat),
    }, avatar(callsign(seat), { bot: isBot(seat), claude: claudeSeat(seat) }), h('span', { class: 'who' }, callsign(seat)))),
    h('li', { class: `gm ${v.phase === 'gm_turn' ? 'now' : ''}`, title: gmLabel() }, avatar(g.names.gmName || 'GM', { gm: true, bot: g.names.gmBot, claude: claudeGmOn(g) }), h('span', { class: 'who' }, 'GM')));
}

// ---------- lobby ----------
const TIMERS: [number, string][] = [[2, '2 min'], [5, '5 min'], [15, '15 min'], [60, '1 hour'], [360, '6 hours'], [1440, '1 day'], [4320, '3 days']];

function seg<T extends string | number | boolean>(label: string, ic: IconName, cur: T, opts: [T, string][], on: (v: T) => void, testid: string): HTMLElement {
  return h('div', { class: 'setting', testid },
    h('span', { class: 'setting-label' }, icon(ic, { size: 15 }), label),
    h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label }, opts.map(([val, txt]) => h('button', {
      type: 'button', class: val === cur ? 'on' : '', role: 'radio', 'aria-checked': String(val === cur), testid: `${testid}-${String(val)}`,
      onclick: () => { if (val !== cur) on(val); },
    }, txt))));
}

/** The two Claude switches, when the server has a key (or one is already on): who Claude plays. */
function claudeSegs(t: NonNullable<Table['table']>, set: (change: Record<string, unknown>) => void): HTMLElement[] {
  const ready = claudeReady(rerender);
  if (!ready && !t.claudeGm && !t.claudePlayers) {
    return ready === false ? [h('p', { class: 'hint small', testid: 'claude-off' }, icon('sparkle', { size: 13 }), ' Claude can play bots once an admin adds an API key (All games tab).')] : [];
  }
  return [
    seg('Claude plays the GM bot', 'sparkle', t.claudeGm, [[false, 'Built-in'], [true, 'Claude']], (x) => set({ claudeGm: x }), 'set-claude-gm'),
    seg('Claude plays the bot players', 'sparkle', t.claudePlayers, [[false, 'Built-in'], [true, 'Claude']], (x) => set({ claudePlayers: x }), 'set-claude-players'),
  ];
}

export function settingsPanel(g: Game, v: GameView): HTMLElement {
  const t = g.names.table;
  if (!t) return h('div');
  const set = (change: Record<string, unknown>): void => { void post('/settings', change); };
  const timer = t.turnMinutes;
  return h('div', { class: 'settings', testid: 'settings' },
    g.names.gmBot ? null : seg('Game Master', 'master', t.gmMode, [['manual', 'Person'], ['late', 'Bot if late'], ['auto', 'Bot']], (x) => set({ gmMode: x }), 'set-gm'),
    seg('Bot skill', 'bot', t.botSkill, [['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard']], (x) => set({ botSkill: x }), 'set-skill'),
    seg('Turn timer', 'clock', TIMERS.some(([m]) => m === timer) ? timer : 0, [...TIMERS.filter(([m]) => m !== 360 && m !== 4320), ...(TIMERS.some(([m]) => m === timer) && (timer === 360 || timer === 4320) ? [[timer, TIMERS.find(([m]) => m === timer)![1]] as [number, string]] : [])], (x) => set({ turnMinutes: x }), 'set-timer'),
    seg('Quiz each turn', 'sparkle', t.quiz, [[true, 'On'], [false, 'Off']], (x) => set({ quiz: x }), 'set-quiz'),
    seg('Late players', 'user', t.autopilot, [[false, 'Skip'], [true, 'Bot plays']], (x) => set({ autopilot: x }), 'set-autopilot'),
    seg('Bot speed', 'bolt', t.botDelay <= 1 ? 1 : t.botDelay <= 3 ? 3 : 8, [[1, 'Fast'], [3, 'Normal'], [8, 'Slow']], (x) => set({ botDelay: x }), 'set-speed'),
    ...claudeSegs(t, set),
    g.names.gmBot ? null : seg('GM uses the starter deck', 'layers', t.gmStarter, [[true, 'On'], [false, 'Off']], (x) => set({ gmStarter: x }), 'set-gm-starter'),
    v.phase === 'lobby' ? null : h('p', { class: 'hint small' }, 'Changes apply from the next turn.'));
}

function lobby(g: Game, v: GameView, isGm: boolean): HTMLElement {
  const manage = canManage(g, v);
  const max = g.names.table?.maxSeats ?? Math.max(v.seats.length, 2);
  const slots: HTMLElement[] = [];
  for (let i = 0; i < max; i++) {
    const x = v.seats[i];
    if (x) {
      const hero = content.heroes.get(x.hero ?? '');
      slots.push(h('div', { class: `slot filled ${v.me?.seat === i ? 'me' : ''}`, testid: 'slot' },
        avatar(callsign(i), { bot: isBot(i), claude: claudeSeat(i), cls: 'lg' }),
        h('div', { class: 'slot-name' }, callsign(i), v.me?.seat === i ? h('span', { class: 'you' }, 'you') : null),
        hero ? h('div', { class: 'slot-hero' }, hero.colours.map((c) => h('span', { class: `mini-orb c-${c}` }, icon(DOMAIN_ICON[c] ?? 'layers', { size: 12 }))), hero.name) : h('div', { class: 'slot-hero dim' }, 'Hero hidden'),
        manage && isBot(i) ? h('button', { type: 'button', class: 'slot-x', title: 'Remove this bot', 'aria-label': `Remove ${callsign(i)}`, testid: 'remove-bot', onclick: () => { void post('/bots/remove', { seat: i }); } }, icon('x', { size: 14 })) : null));
    } else {
      slots.push(h('div', { class: 'slot empty', testid: 'slot-empty' },
        h('span', { class: 'avatar lg ghost' }, icon('user', { size: 20 })),
        h('div', { class: 'slot-name dim' }, 'Open seat'),
        manage ? h('button', { type: 'button', class: 'add-bot', testid: 'add-bot', onclick: () => { void post('/bots', {}); } }, icon('bot', { size: 15 }), 'Add bot') : null));
    }
  }
  const count = h('p', { testid: 'lobby-count', class: 'lobby-count' }, `${v.seats.length} player${v.seats.length === 1 ? '' : 's'} joined`);
  const players = h('ul', { class: 'sr-only', testid: 'lobby-players' }, v.seats.map((x) => h('li', null, callsign(x.seat))));
  const gmCard = h('div', { class: 'gm-slot' }, avatar(g.names.gmName || 'GM', { gm: true, bot: g.names.gmBot, claude: claudeGmOn(g), cls: 'lg' }),
    h('div', null, h('div', { class: 'slot-name' }, gmLabel()), h('div', { class: 'slot-hero' }, icon('master', { size: 13 }), heroName(v.gm.hero))));

  const main = h('section', { class: 'lobby-main panel', testid: 'lobby' },
    h('div', { class: 'lobby-head' }, h('h2', null, 'The table'), count, players),
    h('div', { class: 'vs' }, h('div', { class: 'slots' }, slots), h('div', { class: 'vs-mark' }, 'VS'), gmCard));

  const side: Child[] = [];
  if (v.me) {
    const me = v.seats[v.me.seat];
    side.push(h('section', { class: 'panel' }, h('h3', null, 'Your hero'), heroCard(content.heroes.get(me?.hero ?? ''))));
  }
  if (manage) {
    const start = h('button', {
      class: 'primary huge', testid: 'start-game', disabled: v.seats.length < 2,
      onclick: () => { void post('/start'); },
    }, icon('play', { size: 20 }), v.seats.length < 2 ? 'Need 2 players' : 'Start game');
    side.unshift(h('section', { class: 'panel start-panel' }, start,
      v.seats.length < 2 ? h('p', { class: 'hint small' }, 'Invite people or add bots to fill seats.') : null));
    if (isGm) {
      const zone = h('select', { id: 'gemzone', testid: 'gem-zone' },
        h('option', { value: '' }, 'Anywhere (random)'), ...(['access', 'distribution', 'core'] as const).map((z) => h('option', { value: z }, ZONE_LABEL[z]!)));
      zone.addEventListener('change', () => { void post('/gem-zone', { zone: zone.value || null }); });
      side.push(h('section', { class: 'panel' }, h('h3', null, icon('gem', { size: 15 }), ' Hide the Gem in'), zone));
    }
    side.push(h('section', { class: 'panel' }, h('h3', null, icon('gear', { size: 15 }), ' Settings'), settingsPanel(g, v)));
    side.push(h('details', { class: 'panel' }, h('summary', { testid: 'invite-open' }, icon('link', { size: 15 }), ' Invite people'), inviteForm(g.id)));
  } else {
    side.push(h('section', { class: 'panel' }, h('p', { class: 'hint' }, icon('clock', { size: 14 }), ' Waiting for the host to start the game.')));
  }
  return h('div', { class: 'lobby-wrap' }, main, h('aside', { class: 'lobby-side' }, side));
}

// ---------- the table (board, side panel, dock) ----------
function seatPassives(v: GameView): ReturnType<typeof passivesOf> {
  const hero = content.heroes.get(v.seats[v.me!.seat]?.hero ?? '');
  return passivesOf(hero?.passive ?? []);
}

function odds(v: GameView, d: FixDef, targetId: string): { hit: number; dmg: string } | null {
  const a = v.assets.find((x) => x.id === targetId);
  if (!a) return null;
  const p = seatPassives(v);
  const mods: Mod[] = [];
  if (p.fixPower(d.domain) !== 0 || p.dmg(d.domain) !== 0) mods.push({ src: 'hero', fixPower: p.fixPower(d.domain), dmg: p.dmg(d.domain) });
  // A probe adds FIX; a Bypass ignores the worst snag (both shown in the odds).
  const setup = oddsSetup(d, { probe: a.probe, snags: a.snags.map((x) => ({ snagPower: x.snagPower, domain: x.domain })) }, content.balance.probeFixPower);
  mods.push(...setup.mods);
  const gmHero = content.heroes.get(v.gm.hero);
  const pv = previewFix({
    card: d, assetDomain: a.domain, snags: setup.snags, mods,
    snagBonus: passivesOf(gmHero?.passive ?? []).snagPower(a.domain), lockedIn: a.lockedIn.includes(d.domain), balance: content.balance,
  });
  return { hit: Math.round((pv.hit[0] + pv.hit[1]) / 2), dmg: range(pv.damage) };
}

/** The chip on a site while a Blind Spot card is picked: how many fixes worked there last round (the only clue to a probe). */
function incomingHint(v: GameView, id: string): string {
  const hits = v.events.filter((e) => e.type === 'fixResolved' && (e.data as { target?: string; hit?: boolean }).target === id && (e.data as { hit?: boolean }).hit === true).length;
  return hits > 0 ? `Blind · fixed ${hits}×` : 'Blind';
}

function table(g: Game, v: GameView, isGm: boolean): HTMLElement {
  const sel = g.ui.sel;
  const hand = handOf(v);
  const selCard = sel ? hand.find((c) => c.iid === sel.iid) : undefined;
  const selDef = selCard ? def(selCard.defId) : undefined;
  // A Hop card reaches one link further than the other fixes.
  const reach = reachable(v.assets as never, v.links, { hop: sel?.kind === 'fix' && isHop(selDef) });
  const pickable = new Set<string>();
  const chips = new Map<string, string>();
  if (sel && selDef) {
    for (const a of v.assets) {
      if (a.restored) continue;
      if (sel.kind === 'fix' && reach.has(a.id)) {
        pickable.add(a.id);
        const o = odds(v, selDef as FixDef, a.id);
        if (o) chips.set(a.id, `${o.hit}% · −${o.dmg} faults`);
      } else if (sel.kind === 'check') { pickable.add(a.id); chips.set(a.id, 'Diagnose'); }
      else if (sel.kind === 'snag' && selDef.kind === 'snag') { pickable.add(a.id); chips.set(a.id, `+${range(selDef.snagPower)} SNAG`); }
      else if (sel.kind === 'repair' && selDef.kind === 'repair') { pickable.add(a.id); chips.set(a.id, a.hp < a.maxHp ? `+${Math.min(selDef.heal, a.maxHp - a.hp)} faults` : 'Clear probes'); }
      else if (sel.kind === 'blindSpot' && selDef.kind === 'blindSpot') { pickable.add(a.id); chips.set(a.id, incomingHint(v, a.id)); }
    }
  }
  const fortifying = isGm && g.ui.power === 'asset';
  if (fortifying) {
    const n = content.heroes.get(v.gm.hero)?.active.instant;
    for (const a of v.assets) if (!a.restored) { pickable.add(a.id); chips.set(a.id, `+${n?.e === 'fortify' ? n.n : ''} SNAG`); }
  }
  const onPick = (id: string): void => {
    if (fortifying) { void act({ t: 'gmHeroActive', asset: id }); return; }
    if (!sel) return;
    if (sel.kind === 'fix') void act({ t: 'queueFix', iid: sel.iid, target: id });
    else if (sel.kind === 'check') void act({ t: 'check', iid: sel.iid, target: id });
    else if (sel.kind === 'snag') void act({ t: 'gmSnag', iid: sel.iid, target: id });
    else if (sel.kind === 'repair') void act({ t: 'gmRepair', iid: sel.iid, target: id });
    else if (sel.kind === 'blindSpot') void act({ t: 'gmBlindSpot', iid: sel.iid, target: id });
  };
  const incoming = new Map<string, number>();
  for (const q of v.queue) incoming.set(q.target, (incoming.get(q.target) ?? 0) + 1);
  const flashOn = Date.now() < g.ui.flash.until;
  const board = h('section', { class: `board ${sel || fortifying ? 'targeting' : ''}`, testid: 'board' }, networkSvg(v, {
    reachable: reach, pickable, onPick, chips, incoming, showLocks: !isGm,
    hit: flashOn ? g.ui.flash.hit : undefined, missed: flashOn ? g.ui.flash.missed : undefined,
  }), legend(isGm), gearStrip(v));
  return h('div', { class: 'table' },
    h('div', { class: 'stage' }, board, sidePanel(g, v, isGm)),
    v.phase === 'ended' ? null : isGm ? gmDock(g, v) : playerDock(g, v));
}

function legend(isGm: boolean): HTMLElement {
  const item = (ic: IconName, t: string, cls = ''): HTMLElement => h('span', { class: `lg-item ${cls}` }, icon(ic, { size: 13 }), t);
  return h('div', { class: 'legend' },
    item('warn', 'snags'), item('wrench', 'queued fixes'), isGm ? item('gem', 'the Gem', 'gold') : item('lock', 'out of reach'), item('check', 'back online', 'ok'));
}

function sidePanel(g: Game, v: GameView, isGm: boolean): HTMLElement {
  const tab = g.ui.tab;
  const offersToMe = v.me ? (v.trades ?? []).filter((t) => t.to === v.me!.seat).length : 0;
  const tabs: [Tab, IconName, string, number][] = [
    ['feed', 'list', 'Feed', 0],
    ...(isGm ? [] : [['team', 'users', 'Team', offersToMe] as [Tab, IconName, string, number]]),
    ['chat', 'chat', 'Chat', g.ui.unread],
    ['book', 'bolt', 'Combos', 0],
  ];
  let body: HTMLElement;
  if (tab === 'team' && !isGm) body = teamPanel(g, v);
  else if (tab === 'chat') body = chatPanel(g);
  else if (tab === 'book') body = recipeBook(isGm);
  else body = feed(g, v);
  const manage = canManage(g, v) && v.phase !== 'ended';
  return h('aside', { class: 'side panel' },
    h('nav', { class: 'tabs', role: 'tablist' }, tabs.map(([id, ic, label, badge]) => h('button', {
      type: 'button', role: 'tab', class: tab === id ? 'on' : '', 'aria-selected': String(tab === id), testid: `tab-${id}`,
      onclick: () => { g.ui.tab = id; if (id === 'chat') g.ui.unread = 0; rerender(); },
    }, icon(ic, { size: 15 }), h('span', null, label), badge > 0 ? h('span', { class: 'badge-n' }, String(badge)) : null)),
    manage ? h('button', { type: 'button', class: `tab-gear ${g.ui.settingsOpen ? 'on' : ''}`, title: 'Table settings', 'aria-label': 'Table settings', testid: 'open-settings', onclick: () => { g.ui.settingsOpen = !g.ui.settingsOpen; rerender(); } }, icon('gear', { size: 16 })) : null),
    manage && g.ui.settingsOpen ? h('div', { class: 'side-settings' }, settingsPanel(g, v), v.phase !== 'lobby' && v.me === undefined && v.rotation <= 3 ? h('details', null, h('summary', null, 'Invite link'), inviteForm(g.id)) : null) : null,
    body);
}

function feed(g: Game, v: GameView): HTMLElement {
  const items = g.log.map((e) => ({ e, r: resultRow(v, e, false), d: describe(v, e) })).filter((x) => x.r || x.d);
  return h('section', { class: 'feed', testid: 'log' },
    h('ul', { class: 'events' }, items.slice(-80).reverse().map((x) => x.r ?? h('li', { class: `ev ${x.d!.cls}` }, h('span', { class: 'ev-ic' }, icon(x.d!.ic, { size: 14 })), h('span', null, x.d!.text)))));
}

function chatPanel(g: Game): HTMLElement {
  const input = h('input', { type: 'text', id: 'chat-input', maxlength: 500, placeholder: 'Say something to the table…', value: g.ui.chatDraft, testid: 'chat-input', autocomplete: 'off' });
  input.addEventListener('input', () => { g.ui.chatDraft = input.value; });
  const send = async (): Promise<void> => {
    const body = g.ui.chatDraft.trim();
    if (!body) return;
    const r = await api('POST', `/api/games/${g.id}/chat`, { body });
    if (!r.ok) { toast(errText(r.error), 'error'); return; }
    g.ui.chatDraft = ''; rerender();
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') void send(); });
  return h('section', { class: 'chat', testid: 'chat' },
    h('ul', { class: 'chatlog' }, g.chat.length === 0 ? h('li', { class: 'hint' }, 'No messages yet.') : g.chat.slice(-60).map((m) => h('li', { testid: 'chat-msg' }, avatar(m.callsign), h('div', null, h('b', null, m.callsign), h('div', null, m.body))))),
    h('div', { class: 'row' }, input, h('button', { type: 'button', class: 'icon-btn send', testid: 'chat-send', 'aria-label': 'Send', onclick: () => { void send(); } }, icon('play', { size: 16 }))));
}

function recipeBook(isGm: boolean): HTMLElement {
  const side = isGm ? 'gm' : 'player';
  const chip = (id: string): HTMLElement => {
    const d = def(id);
    return h('span', { class: `rchip c-${d && 'domain' in d ? d.domain : 'any'}` }, icon(d ? KIND_ICON[d.kind] ?? 'layers' : 'layers', { size: 13 }), d?.name ?? id);
  };
  return h('section', { class: 'book', testid: 'combine' },
    h('p', { class: 'hint small' }, 'Hold every part in your hand and a Combine button lights up. Combos are stronger than their parts.'),
    content.recipes.filter((r) => r.side === side).map((r) => h('div', { class: 'recipe' }, r.parts.map((p, i) => [i ? h('span', { class: 'op' }, '+') : null, chip(p)]), h('span', { class: 'op' }, '='), chip(r.result))));
}

function teamPanel(g: Game, v: GameView): HTMLElement {
  const me = v.me!.seat;
  const offers = (v.trades ?? []).filter((x) => x.to === me || x.from === me);
  const cost = content.balance.tradeCost;
  const canTrade = v.phase === 'player_turn' || v.phase === 'gm_turn';
  return h('section', { class: 'team', testid: 'teammates' },
    offers.map((o) => h('div', { class: 'offer', testid: 'offer' },
      h('div', { class: 'offer-line' }, icon('swap', { size: 15 }),
        o.from === me ? `You → ${callsign(o.to)}` : `${callsign(o.from)} offers`),
      h('div', { class: 'offer-cards' }, o.give.map((i) => cardFace(def(findCard(v, i)), { small: true })), icon('swap', { size: 16 }), o.take.map((i) => cardFace(def(findCard(v, i)), { small: true }))),
      h('div', { class: 'row' },
        o.to === me ? h('button', { class: 'primary', testid: 'trade-accept', onclick: () => { void act({ t: 'acceptTrade', tradeId: o.id }); } }, icon('check', { size: 15 }), 'Accept') : null,
        h('button', { testid: 'trade-refuse', onclick: () => { void act({ t: 'refuseTrade', tradeId: o.id }); } }, o.to === me ? 'Refuse' : 'Withdraw')))),
    canTrade ? h('p', { class: 'hint small' }, icon('swap', { size: 13 }), ` Tap a teammate's card to ask for it, then one of yours to give (${cost} ★).`) : null,
    v.seats.filter((x) => x.seat !== me).map((x) => h('div', { class: 'mate', testid: 'teammate' },
      h('div', { class: 'mate-head' }, avatar(callsign(x.seat), { bot: isBot(x.seat), claude: claudeSeat(x.seat) }), h('b', null, callsign(x.seat)),
        h('span', { class: 'dim' }, heroName(x.hero)), h('span', { class: 'grow' }), h('span', { class: 'stars' }, icon('star', { size: 13 }), String(x.stars ?? 0)), x.away ? h('span', { class: 'tag' }, 'away') : null),
      h('div', { class: 'mate-hand' }, (x.hand ?? []).map((c) => cardFace(def(c.defId), {
        small: true, selected: g.ui.trade.take === c.iid,
        onClick: canTrade ? () => { g.ui.trade = g.ui.trade.take === c.iid ? { to: null, take: null } : { to: x.seat, take: c.iid }; g.ui.sel = null; rerender(); } : undefined,
      }))))));
}

function findCard(v: GameView, iid: string): string {
  for (const s of v.seats) for (const c of s.hand ?? []) if (c.iid === iid) return c.defId;
  return iid;
}

function readyRecipes(hand: CardInstance[], side: 'player' | 'gm'): Array<{ id: string; result: string; parts: string[] }> {
  return content.recipes.filter((r) => r.side === side).flatMap((r) => {
    const used = new Set<string>();
    for (const p of r.parts) {
      const c = hand.find((x) => x.defId === p && !used.has(x.iid));
      if (!c) return [];
      used.add(c.iid);
    }
    return [{ id: r.id, result: r.result, parts: [...used] }];
  });
}

// ---------- dock: hint, big button, hand ----------
function dock(hint: Child, actions: Child, hand: HTMLElement, cls = ''): HTMLElement {
  return h('section', { class: `dock ${cls}` }, h('div', { class: 'dock-bar' }, h('div', { class: 'hint-line', testid: 'hint' }, hint), h('div', { class: 'dock-actions' }, actions)), hand);
}

function handRow(cards: HTMLElement[], testid: string, empty: string): HTMLElement {
  return h('div', { class: 'hand', testid }, cards.length ? cards : h('p', { class: 'hint' }, empty));
}

function discardButton(iid: string): HTMLElement {
  return h('button', { type: 'button', class: 'card-x', title: 'Discard this card', 'aria-label': 'Discard', testid: 'discard', onclick: (e: Event) => {
    e.stopPropagation();
    void act({ t: G?.view?.me ? 'release' : 'gmRelease', iids: [iid] });
  } }, icon('x', { size: 12 }));
}

/** Equip or install a card: with every slot taken, ask which equipped card it replaces first. */
function slotCard(g: Game, kind: SlotKind, iid: string, used: readonly CardInstance[] | undefined): void {
  if (slotsFull(used)) { g.ui.replace = { kind, iid }; rerender(); return; }
  void act(slotAction(kind, iid));
}

/** The "which card goes?" picker shown when the slots are full. */
function replaceModal(g: Game, v: GameView): HTMLElement | null {
  const r = g.ui.replace;
  if (!r) return null;
  const used = (r.kind === 'equip' ? v.me ? v.seats[v.me.seat]?.gear : undefined : v.gm.infra) ?? [];
  const incoming = def(handOf(v).find((c) => c.iid === r.iid)?.defId ?? '');
  const close = (): void => { g.ui.replace = null; rerender(); };
  const pick = (iid: string): void => { void act(slotAction(r.kind, r.iid, iid)).then(() => { if (G === g) { g.ui.replace = null; rerender(); } }); };
  return h('div', { class: 'modal-back', testid: 'replace-modal', onclick: (e: Event) => { if (e.target === e.currentTarget) close(); } },
    h('div', { class: 'modal replace', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Replace a card' },
      h('h3', null, icon(r.kind === 'equip' ? 'gear' : 'server', { size: 16 }), ` All slots are taken`),
      h('p', { class: 'hint' }, `${SLOT_VERB[r.kind]} `, h('b', null, incoming?.name ?? 'this card'), ': choose which card it replaces. The replaced card goes to the discard pile.'),
      h('div', { class: 'replace-list' }, used.map((c) => {
        const d = def(c.defId);
        return h('button', { type: 'button', class: `gchip r-${d?.rarity ?? 'normal'} c-${d ? colourOf(d) ?? 'any' : 'any'}`, testid: 'replace-pick', title: d ? gearTitle(d) : '', disabled: g.ui.busy, onclick: () => pick(c.iid) },
          icon(d ? KIND_ICON[d.kind] ?? 'gear' : 'gear', { size: 14 }), d?.name ?? c.defId, d && 'effects' in d ? h('span', { class: 'dim' }, d.effects.map(effectText).join(', ')) : null);
      })),
      h('button', { type: 'button', testid: 'replace-cancel', onclick: close }, 'Cancel')));
}

/** A paid Scry: tap the top cards in the order you want them back (first tap = next card you draw). */
function scryModal(g: Game, v: GameView): HTMLElement | null {
  const cards = v.me?.scry;
  if (!cards || cards.length === 0) return null;
  const order = g.ui.scryOrder.filter((i) => cards.some((c) => c.iid === i));
  const done = order.length === cards.length;
  const send = (list: string[]): void => { void act({ t: 'heroActive', order: list }); };
  return h('div', { class: 'modal-back', testid: 'scry-modal' },
    h('div', { class: 'modal scry', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scry' },
      h('h3', null, icon('eye', { size: 16 }), ` Your top ${cards.length} card${cards.length > 1 ? 's' : ''}`),
      h('p', { class: 'hint' }, 'Tap them in the order you want to draw them: the first one you tap comes next.'),
      h('div', { class: 'scry-list' }, cards.map((c) => {
        const pos = order.indexOf(c.iid);
        return h('div', { class: 'scry-card' }, cardFace(def(c.defId), {
          small: true, selected: pos >= 0, badge: pos >= 0 ? h('span', { class: 'scry-n' }, String(pos + 1)) : null,
          onClick: () => { g.ui.scryOrder = pos >= 0 ? order.filter((i) => i !== c.iid) : [...order, c.iid]; rerender(); },
        }));
      })),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'primary', testid: 'scry-done', disabled: !done || g.ui.busy, onclick: () => send(order) }, icon('check', { size: 15 }), 'Put them back'),
        h('button', { type: 'button', testid: 'scry-keep', disabled: g.ui.busy, onclick: () => send(cards.map((c) => c.iid)) }, 'Keep this order'))));
}

/** Equipped gear per seat and the Game Master's root causes, as small chips under the board. */
function gearStrip(v: GameView): HTMLElement | null {
  const chip = (c: CardInstance): HTMLElement => {
    const d = def(c.defId);
    return h('span', { class: `gchip r-${d?.rarity ?? 'normal'} c-${d ? colourOf(d) ?? 'any' : 'any'}`, testid: 'gear-chip', title: d ? gearTitle(d) : c.defId, tabindex: 0 },
      icon(d ? KIND_ICON[d.kind] ?? 'gear' : 'gear', { size: 13 }), d?.name ?? c.defId);
  };
  const rows: HTMLElement[] = [];
  for (const s of v.seats) {
    if (!s.gear || s.gear.length === 0) continue;
    rows.push(h('div', { class: 'gear-row', testid: 'gear-seat', 'data-seat': s.seat }, h('span', { class: 'strip-label' }, icon('gear', { size: 13 }), callsign(s.seat)), s.gear.map(chip)));
  }
  if (v.gm.infra.length > 0) rows.push(h('div', { class: 'gear-row gm', testid: 'infra-row' }, h('span', { class: 'strip-label' }, icon('server', { size: 13 }), 'Root causes'), v.gm.infra.map(chip)));
  return rows.length === 0 ? null : h('div', { class: 'gear-strip', testid: 'gear-strip' }, rows);
}

function playerDock(g: Game, v: GameView): HTMLElement {
  const me = v.me!;
  const seat = v.seats[me.seat]!;
  const myTurn = v.phase === 'player_turn' && v.turnSeat === me.seat;
  const began = myTurn && me.began;
  const stars = seat.stars ?? 0;
  const pass = seatPassives(v);
  const limit = content.balance.handLimit + pass.handLimit;
  const hand = seat.hand ?? [];
  const over = hand.length - limit;
  const sel = g.ui.sel;
  const reach = reachable(v.assets as never, v.links);
  const reachHop = reachable(v.assets as never, v.links, { hop: true });
  const t = g.ui.trade;

  const mates = v.seats.filter((x) => x.seat !== me.seat);
  const cards = hand.map((c) => {
    const d = def(c.defId);
    const cost = d ? costFor(d, pass) : 0;
    const afford = stars >= cost;
    const slot = slotKind(d);
    const usable = d && (d.kind === 'fix' || d.kind === 'combo' || d.kind === 'check' || d.kind === 'utility' || d.kind === 'resource' || slot !== null);
    const kind: Sel['kind'] | null = !d ? null : slot ?? (d.kind === 'fix' || d.kind === 'combo' ? 'fix' : d.kind === 'check' ? 'check' : d.kind === 'utility' ? 'utility' : d.kind === 'resource' ? 'resource' : null);
    const click = (): void => {
      if (t.take && t.to !== null) { // trading: this card is what we give
        if (stars < content.balance.tradeCost) { toast(`A swap costs ${content.balance.tradeCost} ★`, 'error'); return; }
        void act({ t: 'proposeTrade', to: t.to, give: [c.iid], take: [t.take] });
        return;
      }
      if (!began) { toast(myTurn ? 'Start your turn first' : 'Wait for your turn'); return; }
      if (!usable || !kind) return;
      if (!afford) { toast(`Needs ${cost} ★: you have ${stars}`, 'error'); return; }
      if (kind === 'fix' && (isHop(d) ? reachHop : reach).size === 0) { toast('Nothing is in reach'); return; }
      if (d.kind === 'utility' && d.instant.e === 'giveStars' && mates.length === 0) { toast('There is no teammate to give stars to'); return; }
      g.ui.sel = sel?.iid === c.iid ? null : { kind, iid: c.iid };
      rerender();
    };
    const dim = !t.take && began && (!afford || !usable);
    return cardFace(d, {
      cost, selected: sel?.iid === c.iid, dim, onClick: click, marked: !!t.take,
      corner: began ? discardButton(c.iid) : null,
      badge: !afford && began ? h('span', { class: 'need' }, `need ${cost}`) : null,
    });
  });

  const hero = content.heroes.get(seat.hero ?? '');
  const ownQ = v.queue.filter((q) => q.seat === me.seat);
  const ps = began ? powerState(hero, { used: me.activeUsed, stars, queued: ownQ.length, mates: mates.length }) : null;
  const usePower = (): void => {
    if (!hero || !ps?.enabled || g.ui.busy) return;
    const i = hero.active.instant;
    if (i.e === 'boost') { if (ownQ.length === 1) void act({ t: 'heroActive', qid: ownQ[0]!.qid }); else { g.ui.power = 'qid'; g.ui.sel = null; rerender(); } }
    else if (i.e === 'giveStars') { if (mates.length === 1) void act({ t: 'heroActive', seat: mates[0]!.seat }); else { g.ui.power = 'seat'; g.ui.sel = null; rerender(); } }
    else void act({ t: 'heroActive' });
  };

  let hint: Child;
  const actions: Child[] = [];
  const combos = began ? readyRecipes(hand, 'player') : [];
  if (t.take && t.to !== null) {
    hint = [icon('swap', { size: 18 }), h('span', null, `Asking ${callsign(t.to)} for `, h('b', null, nameOf(findCard(v, t.take))), '. Tap one of your cards to give in return.')];
    actions.push(h('button', { onclick: () => { g.ui.trade = { to: null, take: null }; rerender(); } }, 'Cancel'));
  } else if (v.phase === 'paused' || seat.away) {
    hint = [icon('clock', { size: 18 }), v.phase === 'paused' ? 'Everyone is away. Tap to come back.' : 'You were marked away. Tap to come back.'];
    actions.push(h('button', { class: 'primary', onclick: () => { void post('/back'); } }, "I'm back"));
  } else if (!myTurn) {
    const who = v.phase === 'gm_turn' ? gmLabel() : v.turnSeat !== null ? callsign(v.turnSeat) : 'Someone';
    hint = [h('span', { class: 'pulse-dot' }), v.phase === 'player_turn' && upNext(v) === v.me!.seat ? `${who} is playing. You're up next!` : `${who} is playing. Plan your next move.`];
  } else if (!began) {
    hint = [icon('sparkle', { size: 18 }), g.names.table?.quiz === false ? 'Your turn! Draw your cards.' : 'Your turn! Answer a quick question: right = +1 card.'];
    actions.push(h('button', { class: 'primary huge glow', testid: 'start-turn', disabled: g.ui.busy, onclick: () => { void beginTurn(); } }, icon('play', { size: 20 }), 'Start turn'));
  } else if (g.ui.power === 'qid' || g.ui.power === 'seat') {
    hint = [icon('bolt', { size: 18 }), h('b', null, hero?.name ?? 'Hero power'), g.ui.power === 'qid' ? ' — tap one of your queued fixes to boost it.' : ' — choose a teammate.'];
    if (g.ui.power === 'seat') for (const m of mates) actions.push(h('button', { class: 'primary', testid: 'power-seat', disabled: g.ui.busy, onclick: () => { void act({ t: 'heroActive', seat: m.seat }); } }, callsign(m.seat)));
    actions.push(h('button', { testid: 'cancel', onclick: () => { g.ui.power = null; rerender(); } }, 'Cancel'));
  } else if (sel) {
    const d = def(hand.find((c) => c.iid === sel.iid)?.defId ?? '');
    hint = [icon(d ? KIND_ICON[d.kind] ?? 'wrench' : 'wrench', { size: 18 }), h('b', null, d?.name ?? ''), h('span', null, ` — ${sel.kind === 'resource' ? `pay ${d ? costFor(d, pass) : 0} ★ now for +${d && d.kind === 'resource' && d.side === 'player' ? range(d.gain) : ''} ★ next turn` : d ? verb(d).toLowerCase() : ''}`)];
    if (sel.kind === 'utility' && d?.kind === 'utility') {
      if (d.instant.e === 'giveStars') for (const m of mates) actions.push(h('button', { class: 'primary', testid: 'utility-seat', disabled: g.ui.busy, onclick: () => { void act({ t: 'utility', iid: sel.iid, seat: m.seat }); } }, icon('star', { size: 16 }), `Give ${callsign(m.seat)}`));
      else actions.push(h('button', { class: 'primary', testid: 'play-card', disabled: g.ui.busy, onclick: () => { void act({ t: 'utility', iid: sel.iid }); } }, icon('sparkle', { size: 16 }), 'Play'));
    }
    if (sel.kind === 'resource') actions.push(h('button', { class: 'primary', testid: 'play-card', disabled: g.ui.busy, onclick: () => { void act({ t: 'resource', iid: sel.iid }); } }, icon('star', { size: 16 }), 'Invest'));
    if (sel.kind === 'equip') actions.push(h('button', { class: 'primary', testid: 'equip-card', disabled: g.ui.busy, onclick: () => { slotCard(g, 'equip', sel.iid, seat.gear); } }, icon('gear', { size: 16 }), SLOT_VERB.equip));
    actions.push(h('button', { testid: 'cancel', onclick: () => { g.ui.sel = null; rerender(); } }, 'Cancel'));
  } else if (over > 0) {
    hint = [icon('x', { size: 18 }), `Too many cards: discard ${over} (tap the ✕ on a card).`];
  } else {
    hint = [icon('wrench', { size: 18 }), stars > 0 ? `Tap a card, then a glowing site. Unspent stars do not carry over: next turn you start with ${nextTurnStars(v, content)} ★.` : `Out of stars. End your turn: next turn you start with ${nextTurnStars(v, content)} ★.`];
  }
  if (began && !sel && !t.take && !g.ui.power) {
    if (ps) actions.push(h('button', { type: 'button', class: `power ${ps.enabled ? '' : 'off'}`, testid: 'hero-active', title: ps.title, disabled: g.ui.busy || !ps.enabled, onclick: usePower }, icon('bolt', { size: 16 }), ps.label));
    for (const r of combos.slice(0, 2)) {
      actions.push(h('button', { class: 'combo glow', testid: 'combine-ready', disabled: g.ui.busy, onclick: () => { void act({ t: 'combine', recipe: r.id, parts: r.parts }); } }, icon('bolt', { size: 16 }), `Build ${nameOf(r.result)}`));
    }
    actions.push(h('button', {
      class: `primary huge ${over <= 0 && stars === 0 ? 'glow' : ''}`, testid: 'end-turn', disabled: over > 0 || g.ui.busy,
      onclick: () => { void act({ t: 'endTurn' }); },
    }, over > 0 ? `Discard ${over}` : 'End turn', icon('check', { size: 18 })));
  }
  const queued = v.queue.length > 0 ? h('div', { class: 'queued-strip', testid: 'queue' }, h('span', { class: 'strip-label' }, icon('wrench', { size: 14 }), 'Queued'),
    v.queue.map((q) => {
      const pick = g.ui.power === 'qid' && q.seat === me.seat;
      const boosted = q.mods.some((m) => m.src === 'active');
      return h(pick ? 'button' : 'span', {
        class: `qchip ${pick ? 'pick' : ''}`, testid: pick ? 'power-pick' : 'queued', title: `${callsign(q.seat ?? 0)}: ${nameOf(q.card.defId)} on ${assetName(v, q.target)}${boosted ? ' (boosted)' : ''}`,
        type: pick ? 'button' : undefined, onclick: pick ? () => { void act({ t: 'heroActive', qid: q.qid }); } : undefined,
      }, avatar(callsign(q.seat ?? 0), { bot: isBot(q.seat ?? 0) }), nameOf(q.card.defId), icon('arrowLeft', { size: 12, cls: 'flip-x' }), assetName(v, q.target), boosted ? icon('bolt', { size: 12 }) : null);
    })) : null;
  const handEl = handRow(cards, 'hand', 'No cards in hand.');
  return dock(hint, actions, h('div', null, queued, handEl), myTurn ? 'my-turn' : '');
}

function gmDock(g: Game, v: GameView): HTMLElement {
  const myTurn = v.phase === 'gm_turn' && !g.names.gmBot;
  const hand = v.gmHand ?? [];
  const stars = v.gmStars ?? 0;
  const gmPass = passivesOf(content.heroes.get(v.gm.hero)?.passive ?? []);
  const limit = content.balance.gmHandLimit + gmPass.handLimit;
  const over = hand.length - limit;
  const sel = g.ui.sel;
  const auto = g.names.table?.gmMode === 'auto';

  const cards = hand.map((c) => {
    const d = def(c.defId);
    const cost = d ? costFor(d, gmPass) : 0;
    const afford = stars >= cost;
    const kind: Sel['kind'] | null = !d ? null : slotKind(d) ?? (d.kind === 'snag' ? 'snag' : d.kind === 'counter' ? 'counter' : d.kind === 'rollback' ? 'rollback' : d.kind === 'blindSpot' ? 'blindSpot' : d.kind === 'repair' ? 'repair' : d.kind === 'resource' ? 'gmResource' : null);
    const click = (): void => {
      if (!myTurn) { toast('Wait for your turn'); return; }
      if (!kind) return;
      if (!afford) { toast(`Needs ${cost} ★: you have ${stars}`, 'error'); return; }
      if (kind === 'counter' && v.queue.length === 0) { toast('No fixes to set back'); return; }
      if (kind === 'rollback' && v.queue.every((q) => q.rolledBack)) { toast('No fixes to roll back'); return; }
      g.ui.sel = sel?.iid === c.iid ? null : { kind, iid: c.iid };
      rerender();
    };
    return cardFace(d, { cost, selected: sel?.iid === c.iid, dim: myTurn && !afford, onClick: click, corner: myTurn ? discardButton(c.iid) : null, badge: myTurn && !afford ? h('span', { class: 'need' }, `need ${cost}`) : null });
  });

  const pickRow = sel?.kind === 'counter' || sel?.kind === 'rollback'; // both tap a queued fix
  const incoming = h('div', { class: `incoming-strip ${pickRow ? 'picking' : ''}`, testid: 'gm-queue' },
    h('span', { class: 'strip-label' }, icon('wrench', { size: 14 }), 'Queued fixes'),
    v.phase !== 'gm_turn' ? h('span', { class: 'hint small' }, 'Fixes appear here on your turn (never who sent them).')
      : v.queue.length === 0 ? h('span', { class: 'hint small' }, 'No fixes this round.')
        : v.queue.map((q) => {
          const d = def(q.card.defId) as FixDef | undefined;
          const pickable = pickRow && !(sel?.kind === 'rollback' && q.rolledBack);
          const row = h(pickable ? 'button' : 'div', { class: 'qrow', testid: 'gm-queue-row', type: pickable ? 'button' : undefined },
            h('span', { class: `r-ic c-${d?.domain ?? 'any'}` }, icon('wrench', { size: 14 })),
            h('b', null, d?.name ?? q.card.defId), h('span', { class: 'dim' }, ` → ${assetName(v, q.target)}`),
            d ? h('span', { class: 'stat' }, icon('wrench', { size: 12 }), range(d.fixPower)) : null,
            d ? h('span', { class: 'stat' }, icon('check', { size: 12 }), String(d.dmg)) : null,
            q.mods.length ? h('span', { class: 'tag' }, `set back ×${q.mods.length}`) : null,
            q.rolledBack ? h('span', { class: 'tag kw-tag', title: 'Rolled back: bonuses from gear, heroes, powers and probes are stripped when it resolves' }, 'rolled back') : null);
          if (pickable) { row.setAttribute('data-testid', 'queue-pick'); row.addEventListener('click', () => { void act(sel!.kind === 'rollback' ? { t: 'gmRollback', iid: sel!.iid, qid: q.qid } : { t: 'gmCounter', iid: sel!.iid, qid: q.qid }); }); }
          return row;
        }));

  const gmHero = content.heroes.get(v.gm.hero);
  const liveAssets = v.assets.filter((a) => !a.restored).length;
  const ps = myTurn ? powerState(gmHero, { used: v.gmActiveUsed === true, stars, queued: 1, mates: 1, assets: liveAssets }) : null;
  const usePower = (): void => {
    if (!gmHero || !ps?.enabled || g.ui.busy) return;
    if (gmHero.active.instant.e === 'fortify') { g.ui.power = 'asset'; g.ui.sel = null; rerender(); }
    else void act({ t: 'gmHeroActive' });
  };

  let hint: Child;
  const actions: Child[] = [];
  if (g.names.gmBot) hint = [icon('bot', { size: 18 }), 'A bot is the Game Master.'];
  else if (!myTurn) hint = [h('span', { class: 'pulse-dot' }), v.phase === 'player_turn' ? `Players are repairing${v.turnSeat !== null ? ` (${callsign(v.turnSeat)})` : ''}. Your move comes after.` : 'Waiting.', auto ? ' A bot plays your turns.' : ''];
  else if (g.ui.power === 'asset') {
    hint = [icon('bolt', { size: 18 }), h('b', null, gmHero?.name ?? 'Hero power'), ' — tap a site to make it harder to fix this round.'];
    actions.push(h('button', { testid: 'cancel', onclick: () => { g.ui.power = null; rerender(); } }, 'Cancel'));
  } else if (sel) {
    const d = def(hand.find((c) => c.iid === sel.iid)?.defId ?? '');
    hint = [icon(d ? KIND_ICON[d.kind] ?? 'warn' : 'warn', { size: 18 }), h('b', null, d?.name ?? ''), ` — ${sel.kind === 'counter' ? 'tap a queued fix' : sel.kind === 'rollback' ? 'tap a queued fix to strip its gear, hero, power and probe bonuses' : sel.kind === 'blindSpot' ? 'tap a site to search it for a probe' : sel.kind === 'gmResource' ? 'invest for next turn' : sel.kind === 'install' ? 'put it in a root cause slot' : 'tap a glowing site'}`];
    if (sel.kind === 'gmResource') actions.push(h('button', { class: 'primary', testid: 'play-card', onclick: () => { void act({ t: 'gmResource', iid: sel.iid }); } }, icon('star', { size: 16 }), 'Invest'));
    if (sel.kind === 'install') actions.push(h('button', { class: 'primary', testid: 'install-card', disabled: g.ui.busy, onclick: () => { slotCard(g, 'install', sel.iid, v.gm.infra); } }, icon('server', { size: 16 }), SLOT_VERB.install));
    actions.push(h('button', { testid: 'cancel', onclick: () => { g.ui.sel = null; rerender(); } }, 'Cancel'));
  } else if (over > 0) hint = [icon('x', { size: 18 }), `Too many cards: discard ${over} (tap the ✕ on a card).`];
  else hint = [icon('warn', { size: 18 }), 'Tap a card: add a snag to a site, set back or roll back a fix, blind a probe or bring faults back. Keep the Gem dark!'];
  if (myTurn && !sel && !g.ui.power) {
    if (ps) actions.push(h('button', { type: 'button', class: `power ${ps.enabled ? '' : 'off'}`, testid: 'gm-hero-active', title: ps.title, disabled: g.ui.busy || !ps.enabled, onclick: usePower }, icon('bolt', { size: 16 }), ps.label));
    for (const r of readyRecipes(hand, 'gm').slice(0, 2)) actions.push(h('button', { class: 'combo glow', testid: 'combine-ready', onclick: () => { void act({ t: 'gmCombine', recipe: r.id, parts: r.parts }); } }, icon('bolt', { size: 16 }), `Build ${nameOf(r.result)}`));
    actions.push(h('button', { class: 'primary huge', testid: 'gm-end-turn', disabled: over > 0 || g.ui.busy, onclick: () => { void act({ t: 'gmEndTurn' }); } }, over > 0 ? `Discard ${over}` : 'End turn', icon('check', { size: 18 })));
  }
  return dock(hint, actions, h('div', null, incoming, handRow(cards, 'gm-hand', g.names.gmBot ? '' : 'No cards in hand.')), myTurn ? 'my-turn' : '');
}

// ---------- quiz ----------
function quizModal(q: Quiz): HTMLElement {
  const g = G!;
  const total = 90;
  const left = h('span', { class: 'timer', testid: 'quiz-timer' }, `${total}`);
  const ring = h('div', { class: 'ring', style: '--p:1' }, left);
  const tick = (): void => {
    const sec = Math.max(0, Math.ceil((q.until - Date.now()) / 1000));
    left.textContent = q.feedback ? '' : String(sec);
    ring.style.setProperty('--p', String(q.feedback ? 0 : sec / total));
  };
  tick();
  const timer = window.setInterval(() => { if (!left.isConnected || q.feedback) { window.clearInterval(timer); return; } tick(); }, 1000);
  const fb = q.feedback;
  const letters = ['A', 'B', 'C', 'D'];
  return h('div', { class: 'modal-back', testid: 'quiz-modal' }, h('div', { class: `modal quiz ${fb ? (fb.correct ? 'won' : 'lost') : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Quiz' },
    h('div', { class: 'quiz-head' }, h('span', { class: 'quiz-tag' }, icon('sparkle', { size: 14 }), 'Bonus card question'), fb ? null : ring),
    h('p', { class: 'q', testid: 'quiz-text' }, q.text),
    h('div', { class: 'opts' }, q.options.map((o, i) => h('button', {
      testid: `quiz-option-${i}`, disabled: !!fb || g.ui.busy,
      class: `opt o${i} ${fb ? (i === fb.rightChoice ? 'right' : i === fb.picked ? 'wrong' : 'fade') : ''}`, onclick: () => { void answerQuiz(i); },
    }, h('span', { class: 'letter' }, letters[i]), h('span', null, o)))),
    fb ? h('div', { class: `feedback ${fb.correct ? 'ok' : 'bad'}`, testid: 'quiz-feedback' },
      h('div', { class: 'fb-big' }, icon(fb.correct ? 'check' : 'x', { size: 28 }), fb.correct ? 'Correct! +1 card' : 'Not this time'),
      h('details', { open: !fb.correct }, h('summary', null, 'Why?'), h('p', null, fb.explanation)),
      h('button', { class: 'primary huge', testid: 'quiz-close', onclick: () => { g.ui.quiz = null; rerender(); } }, 'Play', icon('play', { size: 18 }))) : null));
}

// ---------- results overlay ----------
function resultsOverlay(g: Game, v: GameView): HTMLElement {
  const list = g.ui.overlay ?? [];
  const animate = !g.ui.overlayShown;
  g.ui.overlayShown = true;
  const hits = list.filter((e) => e.type === 'fixResolved' && (e.data as { hit: boolean }).hit);
  const dmg = hits.reduce((s2, e) => s2 + Number((e.data as { damage: number }).damage), 0);
  const fell = v.assets.filter((a) => a.restored && hits.some((e) => (e.data as { target: string }).target === a.id));
  return h('div', { class: 'modal-back soft', testid: 'results-overlay', onclick: (e: Event) => { if (e.target === e.currentTarget) { g.ui.overlay = null; rerender(); } } },
    h('div', { class: `modal results ${animate ? 'anim' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Round results' },
      h('div', { class: 'res-head' }, icon('dice', { size: 26 }), h('div', null, h('h2', null, 'Round results'),
        h('p', { class: 'dim' }, `${hits.length} of ${list.length} fix${list.length === 1 ? '' : 'es'} worked · ${dmg} faults cleared`))),
      h('ul', { class: 'res-list' }, list.map((e, i) => resultRow(v, e, animate, i))),
      fell.length ? h('div', { class: 'fell' }, icon('check', { size: 18 }), `${fell.map((a) => a.name).join(', ')} back online! New sites are in reach.`) : null,
      h('button', { class: 'primary huge', testid: 'overlay-close', onclick: () => { g.ui.overlay = null; rerender(); } }, 'Continue')));
}

// ---------- end ----------
function endScreen(g: Game, v: GameView, isGm: boolean): HTMLElement {
  const base = content.balance.drawPerTurn;
  const quiz = new Map<number, { n: number; bonus: number }>();
  const heroDraw = (seat: number): number => passivesOf(content.heroes.get(v.seats[seat]?.hero ?? '')?.passive ?? []).draw;
  for (const e of g.log) {
    if (e.type !== 'turnBegan') continue;
    const d = e.data as { seat: number; drew?: number };
    const q = quiz.get(d.seat) ?? { n: 0, bonus: 0 };
    q.n += 1;
    if ((d.drew ?? 0) > base + heroDraw(d.seat)) q.bonus += 1;
    quiz.set(d.seat, q);
  }
  const won = v.winner === 'players' ? !isGm : v.winner === 'gm' ? isGm : null;
  const hits = g.log.filter((e) => e.type === 'fixResolved' && (e.data as { hit: boolean }).hit).length;
  const shots = g.log.filter((e) => e.type === 'fixResolved').length;
  return h('section', { class: `end-banner ${won === true ? 'won' : won === false ? 'lost' : ''}`, testid: 'end-screen' },
    h('div', { class: 'trophy' }, icon(won === false ? 'power' : 'trophy', { size: 54 })),
    h('h2', null, v.winner === 'players' ? 'The players brought the network back' : v.winner === 'gm' ? 'The blackout goes on' : 'Game over'),
    h('p', { class: 'dim' }, v.winner === 'players' ? 'The Gem is back online.' : v.winner === 'gm' ? 'The Gem stayed dark to the last round.' : g.log.some((e) => e.type === 'gameEnded' && (e.data as { reason?: string }).reason === 'cards_changed')
      ? 'Blackout’s cards were updated, so this game could not go on. You keep the points you earned.' : 'The game was closed.'),
    h('div', { class: 'end-stats' },
      v.assets.filter((a) => a.gem).map((a) => h('div', { class: 'end-stat gold', testid: 'gem-reveal' }, icon('gem', { size: 22 }), h('b', null, a.name), h('span', null, 'held the Gem'))),
      h('div', { class: 'end-stat' }, icon('wrench', { size: 22 }), h('b', null, `${hits}/${shots}`), h('span', null, 'fixes worked')),
      h('div', { class: 'end-stat' }, icon('check', { size: 22 }), h('b', null, String(v.assets.filter((a) => a.restored).length)), h('span', null, 'sites restored'))),
    h('table', { class: 'reveal' }, h('thead', null, h('tr', null, ['Player', 'Hero', 'Turns', 'Quiz bonus', 'Cards left'].map((t) => h('th', null, t)))),
      h('tbody', null, v.seats.map((x) => h('tr', { testid: 'reveal-row' },
        h('td', null, avatar(callsign(x.seat), { bot: isBot(x.seat) }), ' ', callsign(x.seat)), h('td', null, heroName(x.hero)),
        h('td', null, String(quiz.get(x.seat)?.n ?? 0)), h('td', null, String(quiz.get(x.seat)?.bonus ?? 0)), h('td', null, String(x.hand?.length ?? 0)))))),
    h('p', { class: 'dim small' }, `Game Master: ${gmLabel()} (${heroName(v.gm.hero)})`),
    h('a', { href: '/', 'data-nav': true, class: 'button primary' }, 'Back to your games'));
}
