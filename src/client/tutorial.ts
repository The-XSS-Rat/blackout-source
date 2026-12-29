// The New players guide: the lesson list, the home-screen button, and the coach panel shown inside a lesson game.
// A lesson game is an ordinary game. The coach reads only what this player's own screen already has (their view, the events they receive,
// what they have selected), so nothing hidden can reach it. Steps advance when the matching event arrives, never on a timer.
import { api, errText } from './api.ts';
import { content } from './content.ts';
import { h } from './dom.ts';
import { ladderNote } from './ladder.ts';
import { setCoach } from './game.ts';
import type { CoachSnap } from './game.ts';
import { icon } from './icons.ts';
import { topBar } from './nav.ts';
import type { NavMe } from './nav.ts';
import { toast } from './ui.ts';
import type { GameView } from '../rules/views.ts';

type Ev = GameView['events'][number];
interface LessonRow { lesson: number; title: string; blurb: string; done: boolean; gameId: string | null }
interface Progress { lessons: LessonRow[]; finishedGames: number }

/** Moves to a page of the app without a reload (main.ts listens for popstate). */
function go(path: string): void { history.pushState(null, '', path); window.dispatchEvent(new PopStateEvent('popstate')); }

// ---------------------------------------------------------------- the lesson list and the home button

async function startLesson(n: number): Promise<void> {
  const r = await api<{ gameId: string; lesson: number }>('POST', `/api/tutorial/${n}/start`, {});
  if (!r.ok) { toast(errText(r.error), 'error'); return; }
  known.set(r.data.gameId, n);
  go(`/play/${r.data.gameId}`);
}

/** The big button on the home screen. It glows for a player with no finished games who has not done every lesson. */
export function guideButton(): HTMLElement {
  const sub = h('span', { class: 'gb-sub' }, '5 short lessons, one mechanic at a time');
  const a = h('a', { href: '/tutorial', 'data-nav': true, class: 'guide-banner', testid: 'guide-button' },
    h('span', { class: 'gb-ic' }, icon('sparkle', { size: 26 })),
    h('span', { class: 'gb-main' }, h('b', null, 'New players guide'), sub),
    h('span', { class: 'gb-go' }, icon('play', { size: 18 })));
  void api<Progress>('GET', '/api/tutorial').then((r) => {
    if (!r.ok) return;
    const done = r.data.lessons.filter((l) => l.done).length;
    const total = r.data.lessons.length;
    if (done > 0) sub.textContent = done === total ? 'All lessons done. Replay any time.' : `${done} of ${total} lessons done`;
    if (r.data.finishedGames === 0 && done < total) a.classList.add('new', 'glow');
  });
  return a;
}

export function tutorialScreen(me: NavMe, onSignOut: () => void): HTMLElement {
  const list = h('ul', { class: 'lessons', testid: 'lessons' }, h('li', { class: 'hint' }, 'Loading…'));
  const root = h('main', { class: 'wrap narrow', testid: 'tutorial-screen' },
    topBar(me, 'games', onSignOut),
    h('h1', null, 'New players guide'),
    h('p', { class: 'hint' }, 'Five short games against a bot. Each one teaches one thing. Skip or leave any time.'),
    list, ladderNote());
  void api<Progress>('GET', '/api/tutorial').then((r) => {
    if (!r.ok) { list.replaceChildren(h('li', { class: 'error' }, errText(r.error))); return; }
    const firstOpen = r.data.lessons.find((l) => !l.done)?.lesson;
    list.replaceChildren(...r.data.lessons.map((l) => h('li', { class: `lesson ${l.done ? 'done' : ''} ${l.lesson === firstOpen ? 'next' : ''}`, testid: 'lesson' },
      h('span', { class: 'lesson-n' }, l.done ? icon('check', { size: 18 }) : String(l.lesson)),
      h('span', { class: 'lesson-main' }, h('b', null, l.title), h('span', { class: 'dim' }, l.blurb)),
      l.gameId ? h('a', { class: 'button', href: `/play/${l.gameId}`, 'data-nav': true, testid: 'lesson-resume' }, 'Resume') : null,
      h('button', {
        type: 'button', class: l.lesson === firstOpen && !l.gameId ? 'primary' : '', testid: `lesson-start-${l.lesson}`,
        onclick: (e: Event) => { (e.currentTarget as HTMLButtonElement).disabled = true; void startLesson(l.lesson); },
      }, icon('play', { size: 15 }), l.done ? 'Replay' : l.gameId ? 'Restart' : 'Start'))));
  });
  return root;
}

// ---------------------------------------------------------------- the coach: steps

interface Ctx {
  v: GameView; log: Ev[]; base: number; sel: CoachSnap['sel']; acked: boolean;
}
interface Step {
  /** One or two short sentences. */
  text: (c: Ctx) => string;
  /** CSS selectors (inside the game screen) to light up. */
  hl: (c: Ctx) => string[];
  /** The log position just after the event that finishes the step, or null while it is not done. */
  done: (c: Ctx) => number | null;
  /** A "Got it" button finishes the step (the player reads something first). */
  ack?: string;
  /** Not an event: a tap. On a reload it counts as done once the step after it is done. */
  soft?: boolean;
}
interface Lesson { title: string; steps: Step[] }

const SEL = {
  start: '[data-testid="start-turn"]', end: '[data-testid="end-turn"]', hand: '[data-testid="hand"]',
  fix: '[data-testid="hand"] .card.k-fix', gear: '[data-testid="hand"] .card.k-gear', asset: '[data-testid="asset-pick"]',
  hero: '[data-testid="hero-active"]', equip: '[data-testid="equip-card"]', feed: '[data-testid="log"]', result: '[data-testid="result"]',
  board: '[data-testid="board"]', stars: '[data-testid="stars"]',
};
const card = (id: string): string => `[data-testid="hand"] .card[data-card="${id}"]`;
const nm = (id: string): string => content.cards.get(id)?.name ?? id;
const assetName = (c: Ctx, id: string): string => c.v.assets.find((a) => a.id === id)?.name ?? id;
const data = (e: Ev): Record<string, any> => e.data as Record<string, any>;

const me = (c: Ctx): number => c.v.me?.seat ?? 0;
const myTurn = (c: Ctx): boolean => c.v.phase === 'player_turn' && c.v.turnSeat === c.v.me?.seat;
const began = (c: Ctx): boolean => myTurn(c) && c.v.me?.began === true;

/** The log position after the first matching event since the step began. */
function after(c: Ctx, type: string, pred?: (d: Record<string, any>) => boolean): number | null {
  for (let i = c.base; i < c.log.length; i++) if (c.log[i]!.type === type && (!pred || pred(data(c.log[i]!)))) return i + 1;
  return null;
}
const since = (c: Ctx, type: string): Ev[] => c.log.slice(c.base).filter((e) => e.type === type);
const turnBegan = (c: Ctx): number | null => after(c, 'turnBegan', (d) => d.seat === me(c));
const turnEnded = (c: Ctx): number | null => after(c, 'turnEnded', (d) => d.seat === me(c));
const queued = (c: Ctx, ids?: string[]): number | null => after(c, 'fixQueued', (d) => !ids || ids.includes(d.card));
const resolved = (c: Ctx): number | null => after(c, 'fixResolved');
const tap = (c: Ctx, ok: boolean): number | null => (ok ? c.log.length : null);
const ack = (c: Ctx): number | null => tap(c, c.acked);

/** What to tap next while the player is fixing: Start turn, then a card, then a target (and End turn once something is queued). */
function turnHl(c: Ctx): string[] {
  if (!myTurn(c)) return [];
  if (!began(c)) return [SEL.start];
  if (c.sel) return [SEL.asset];
  return c.v.queue.some((q) => q.seat === me(c)) ? [SEL.fix, SEL.end] : [SEL.fix];
}
const fixHl = (c: Ctx): string[] => (c.sel ? [SEL.asset] : [SEL.fix]);
const waitText = 'The GM bot is playing. Fixes resolve when it finishes.';
/** Text that follows the turn: waits for the GM when it is not the player's turn. */
const play = (c: Ctx, mine: string): string => (c.v.phase === 'gm_turn' ? waitText : mine);

const START: Step = { text: () => '', hl: (c) => turnHl(c), done: turnBegan };

/** Result of the player's latest fix, for the "what happened" notes (the step starts just after it, so look at the whole log). */
function lastResult(c: Ctx): Record<string, any> | null {
  const r = c.log.filter((e) => e.type === 'fixResolved' && data(e).seat === me(c));
  return r.length ? data(r[r.length - 1]!) : null;
}
const resultNote = (c: Ctx): string => {
  const r = lastResult(c);
  if (!r) return 'Look in the feed for what happened.';
  return r.hit ? `FIXED ${r.damage} faults. It was ${r.hitChance}% to work: dice decide.` : `NO FIX. It was only ${r.hitChance}% to work. Dice decide, so try again.`;
};

/** Where the Gem is, once the player has worked it out: diagnosed directly, or the other Access site after a miss. */
function gemAsset(c: Ctx): string | null {
  const scouts = c.log.filter((e) => e.type === 'checkUsed' && data(e).seat === me(c));
  const hit = scouts.find((e) => data(e).result?.gem === true);
  if (hit) return data(hit).target;
  const miss = scouts.find((e) => data(e).result?.gem === false && c.v.assets.find((a) => a.id === data(e).target)?.zone === 'access');
  return miss ? c.v.assets.filter((a) => a.zone === 'access' && a.id !== data(miss).target).map((a) => a.id)[0] ?? null : null;
}
/** The internet edge site linked to the Gem's site. */
function gate(c: Ctx, gem: string): string | null {
  for (const [x, y] of c.v.links) {
    const o = x === gem ? y : y === gem ? x : null;
    if (o && c.v.assets.find((a) => a.id === o)?.zone === 'edge') return o;
  }
  return null;
}

const LESSONS: Lesson[] = [
  { title: 'Repair basics', steps: [ // 1. repair basics
    { ...START, text: () => 'Welcome! The network is down. You repair it while a bot runs the outage. Tap Start turn.' },
    { text: () => 'You have stars (★) to spend. Fix cards cost 1 or 2. Tap a Fix card.', hl: () => [SEL.fix, SEL.stars], soft: true, done: (c) => tap(c, c.sel?.kind === 'fix') },
    { text: () => 'Now tap a glowing site. The chip shows the chance it works and the faults it clears.', hl: () => [SEL.asset], done: (c) => queued(c) },
    { text: (c) => play(c, 'Queued! More fixes, more chances: queue another, or tap End turn.'), hl: (c) => (myTurn(c) ? (c.sel ? [SEL.asset] : [SEL.fix, SEL.end]) : []), done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: (c) => resultNote(c), hl: () => [SEL.result], ack: 'Got it', soft: true, done: ack },
    { text: (c) => play(c, 'A site with 0 faults is back ONLINE. Keep fixing until you restore one.'), hl: turnHl, done: (c) => tap(c, c.v.assets.some((a) => a.restored)) },
    { text: () => 'You brought a site back online! Those are the repair basics.', hl: () => [SEL.board], ack: 'Finish lesson', done: ack },
  ] },
  { title: 'Reach and zones', steps: [ // 2. reach and zones
    { ...START, text: () => 'Only internet edge sites (left) can be fixed at first. Padlocks are out of reach. Tap Start turn.' },
    { text: () => `The Gem is in the Access zone here. Tap ${nm('topology-discovery')}, then an Access site, to diagnose it.`, hl: (c) => (c.sel ? [SEL.asset] : [card('topology-discovery')]), done: (c) => after(c, 'checkUsed') },
    { text: (c) => {
      const g = gemAsset(c);
      const r = c.log.filter((e) => e.type === 'checkUsed' && data(e).seat === me(c)).pop();
      return r && data(r).result?.gem === true ? 'The Gem is there! That is the site you must bring back to win.'
        : g ? `No Gem there, so it is in ${assetName(c, g)}. That is the site you must bring back to win.` : 'A check shows whether a site holds the Gem.';
    }, hl: () => [SEL.board], ack: 'Got it', soft: true, done: ack },
    { text: (c) => {
      const g = gemAsset(c);
      const o = g ? gate(c, g) : null;
      return play(c, o ? `Zones go internet edge, access, distribution, core. Restore ${assetName(c, o)} first: it is linked to the Gem's site.` : 'You can reach internet edge sites, or sites linked to one that is back online. Restore an internet edge site.');
    }, hl: turnHl, done: (c) => { const g = gemAsset(c); const o = g ? gate(c, g) : null; return tap(c, o ? c.v.assets.find((a) => a.id === o)?.restored === true : c.v.assets.some((a) => a.restored && a.zone === 'edge')); } },
    { text: (c) => play(c, 'The path is up! Sites linked to one that is online now glow. Fix the Gem site to win.'), hl: turnHl, done: (c) => tap(c, c.v.phase === 'ended') },
  ] },
  { title: 'The outage fights back', steps: [ // 3. the outage fights back
    { ...START, text: () => 'Now the Game Master makes trouble. Tap Start turn and answer the quiz: right = +1 card.' },
    { text: () => 'Queue a fix on any glowing site.', hl: fixHl, done: (c) => queued(c) },
    { text: (c) => play(c, 'Tap End turn. The GM adds snags before your fixes resolve.'), hl: () => [SEL.end], done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: (c) => {
      const turnAt = c.log.map((e) => e.type).lastIndexOf('gmTurnBegan');
      const d = c.log.slice(Math.max(0, turnAt)).filter((e) => e.type === 'snagPlaced');
      return d.length === 0 ? 'The GM held back this time. Snags usually go on sites being fixed.'
        : `The GM put ${d.length === 1 ? 'a snag' : `${d.length} snags`} on ${[...new Set(d.map((e) => assetName(c, data(e).target)))].join(' and ')}. Snags lower the chance that a fix works.`;
    }, hl: () => [SEL.board, SEL.result], ack: 'Got it', soft: true, done: ack },
    { text: (c) => play(c, 'Your turn again. Tap a Fix card: the chips show lower odds on sites with snags.'), hl: turnHl, done: (c) => queued(c) },
    { text: (c) => play(c, 'Tap End turn, then open "why?" on the result to see the dice.'), hl: (c) => [SEL.end, ...(c.v.phase === 'gm_turn' ? [SEL.feed] : [])], done: resolved },
    { text: () => 'Snags clear up after a few rounds. Read the feed to see what the GM did.', hl: () => [SEL.feed], ack: 'Finish lesson', done: ack },
  ] },
  { title: 'Gear and hero power', steps: [ // 4. gear and hero power
    { ...START, text: () => 'Gear gives a bonus every turn. Tap Start turn.' },
    { text: () => `Tap ${nm('browser-developer-tools')}, then Equip. It adds FIX to web fixes.`, hl: (c) => (c.sel?.kind === 'equip' ? [SEL.equip] : [SEL.gear]), done: (c) => after(c, 'gearEquipped') },
    { text: () => 'Queue a fix. Your gear helps it work.', hl: fixHl, done: (c) => queued(c) },
    { text: () => 'Your hero has a power. Tap the lightning button to boost the queued fix.', hl: () => [SEL.hero], done: (c) => after(c, 'heroActiveUsed') },
    { text: (c) => play(c, 'Tap End turn.'), hl: () => [SEL.end], done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: (c) => `${resultNote(c)} Gear and power added FIX to the roll.`, hl: () => [SEL.result], ack: 'Finish lesson', done: ack },
  ] },
  { title: 'Keywords and probes', steps: [ // 5. keywords and probes
    { ...START, text: () => 'Some cards have keywords. Tap Start turn.' },
    { text: () => `Probe: a fix that works leaves a monitoring probe, which boosts later fixes there. Play ${nm('synthetic-monitor')}.`, hl: (c) => (c.sel ? [SEL.asset] : [card('synthetic-monitor')]), done: (c) => queued(c, ['synthetic-monitor']) },
    { text: () => `Hop reaches one link further. Play ${nm('add-a-static-route')} on a deeper site.`, hl: (c) => (c.sel ? [SEL.asset] : [card('add-a-static-route')]), done: (c) => queued(c, ['add-a-static-route']) },
    { text: () => `Reclaim: a fix that works earns stars next turn. Play ${nm('prune-the-vlans')}.`, hl: (c) => (c.sel ? [SEL.asset] : [card('prune-the-vlans')]), done: (c) => queued(c, ['prune-the-vlans']) },
    { text: (c) => play(c, 'Tap End turn.'), hl: () => [SEL.end], done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: () => 'Tags on each result show which keyword fired: PROBE, RECLAIM.', hl: () => [SEL.result], ack: 'Got it', soft: true, done: ack },
    { text: (c) => play(c, `Chain: a second fix of the same colour on one site clears extra faults. Queue ${nm('correct-the-subnet-mask')} and another addressing fix on the same site.`),
      hl: (c) => (!myTurn(c) ? [] : !began(c) ? [SEL.start] : c.sel ? [SEL.asset] : [card('correct-the-subnet-mask'), card('flush-the-dns-cache'), card('renew-the-lease')]),
      done: (c) => {
        const q = since(c, 'fixQueued').map(data);
        const spray = q.find((d) => d.card === 'correct-the-subnet-mask');
        return spray && q.some((d) => d !== spray && d.target === spray.target && content.cards.get(d.card) && 'domain' in content.cards.get(d.card)! && (content.cards.get(d.card) as { domain: string }).domain === 'addressing') ? c.log.length : null;
      } },
    { text: (c) => play(c, 'Tap End turn.'), hl: () => [SEL.end], done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: (c) => play(c, `Bypass ignores the worst snag. Play ${nm('anycast-failover')} on a site with a snag badge.`),
      hl: (c) => (!myTurn(c) ? [] : !began(c) ? [SEL.start] : c.sel ? [SEL.asset] : [card('anycast-failover')]), done: (c) => queued(c, ['anycast-failover']) },
    { text: (c) => play(c, 'Tap End turn.'), hl: () => [SEL.end], done: turnEnded },
    { text: () => waitText, hl: () => [SEL.board], done: resolved },
    { text: () => 'Bypass went around the worst snag. You know every keyword now.', hl: () => [SEL.result], ack: 'Finish lesson', done: ack },
  ] },
];

// ---------------------------------------------------------------- the coach: state and panel

interface State { lesson: number; idx: number; base: number; acked: boolean; replay: boolean; finished: boolean; reported: boolean }
const known = new Map<string, number | null>(); // game id -> lesson number (null: not a lesson game)
const asked = new Set<string>();
const states = new Map<string, State>();

const KEY = (id: string): string => `bo-coach-${id}`;
function load(id: string, lesson: number): State {
  const st: State = { lesson, idx: 0, base: 0, acked: false, replay: true, finished: false, reported: false };
  try {
    const raw = JSON.parse(sessionStorage.getItem(KEY(id)) ?? 'null') as { idx?: number; base?: number } | null;
    if (raw && Number.isInteger(raw.idx) && Number.isInteger(raw.base)) { st.idx = raw.idx!; st.base = raw.base!; }
  } catch { /* storage may be blocked: the steps replay from the event log */ }
  return st;
}
function save(id: string, st: State): void {
  try { sessionStorage.setItem(KEY(id), JSON.stringify({ idx: st.idx, base: st.base })); } catch { /* optional */ }
}

function ctxOf(snap: CoachSnap, st: State): Ctx { return { v: snap.view, log: snap.log, base: Math.min(st.base, snap.log.length), sel: snap.sel, acked: st.acked }; }

function advance(snap: CoachSnap, st: State): void {
  const steps = LESSONS[st.lesson - 1]!.steps;
  for (;;) {
    const step = steps[st.idx];
    if (!step) { st.finished = true; return; }
    const c = ctxOf(snap, st);
    let r = step.done(c);
    // Reopening a lesson: a tap step leaves no event, so it counts as done once the step after it is
    if (r === null && st.replay && step.soft && steps[st.idx + 1]?.done(c) != null) r = c.base;
    if (r === null) return;
    st.idx++; st.base = r; st.acked = false;
    save(snap.gameId, st);
  }
}

function report(st: State): void {
  if (st.reported) return;
  st.reported = true;
  void api('POST', `/api/tutorial/${st.lesson}/complete`, {}); // a 409 (nothing played) or a game that already ended is fine: the server decides
}

function dots(st: State, n: number): HTMLElement {
  return h('span', { class: 'coach-dots', 'aria-label': `Step ${Math.min(st.idx + 1, n)} of ${n}` }, Array.from({ length: n }, (_, i) => h('i', { class: i < st.idx ? 'done' : i === st.idx ? 'now' : '' })));
}

function panel(snap: CoachSnap, st: State, title: string, body: Child, actions: Child): HTMLElement {
  const n = LESSONS[st.lesson - 1]!.steps.length;
  return h('section', { class: 'coach', testid: 'coach', role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'coach-head' }, icon('sparkle', { size: 15 }), h('b', null, `Lesson ${st.lesson}: ${title}`), dots(st, n)),
    h('p', { class: 'coach-text', testid: 'coach-text' }, body),
    h('div', { class: 'coach-actions' }, actions));
}
type Child = Node | string | null | undefined | false | Child[];

const exitLink = (): HTMLElement => h('a', { href: '/tutorial', 'data-nav': true, class: 'coach-link', testid: 'coach-exit' }, 'Exit guide');

function coach(root: HTMLElement, snap: CoachSnap): void {
  const lesson = known.get(snap.gameId);
  if (lesson === undefined) {
    if (!asked.has(snap.gameId)) {
      asked.add(snap.gameId);
      void api<Progress>('GET', '/api/tutorial').then((r) => {
        const row = r.ok ? r.data.lessons.find((l) => l.gameId === snap.gameId) : undefined;
        known.set(snap.gameId, row ? row.lesson : null);
        if (row) snap.rerender();
      });
    }
    return;
  }
  if (lesson === null || !LESSONS[lesson - 1]) return;
  let st = states.get(snap.gameId);
  if (!st) { st = load(snap.gameId, lesson); states.set(snap.gameId, st); }
  advance(snap, st);
  st.replay = false;
  const title = LESSONS[lesson - 1]!.title;
  const steps = LESSONS[lesson - 1]!.steps;
  root.classList.add('tutorial');
  const hud = root.firstElementChild;
  if (!hud) return;
  const ended = snap.view.phase === 'ended';
  if (ended || st.finished) {
    report(st);
    const won = snap.view.winner === 'players';
    const finished = st.finished || won;
    const next = lesson < LESSONS.length;
    hud.append(panel(snap, st, title,
      finished ? (next ? 'Lesson complete! Ready for the next one?' : 'Lesson complete. That is the whole guide. Go and play!') : 'This lesson game is over. Try it again, or move on.',
      [
        next ? h('button', { type: 'button', class: 'primary', testid: 'coach-next', onclick: () => { void startLesson(lesson + 1); } }, icon('play', { size: 15 }), 'Next lesson') : h('a', { class: 'button primary', href: '/', 'data-nav': true, testid: 'coach-home' }, 'Back to games'),
        !finished ? h('button', { type: 'button', testid: 'coach-retry', onclick: () => { void startLesson(lesson); } }, 'Try again') : null,
        exitLink()]));
    return;
  }
  const step = steps[st.idx]!;
  const c = ctxOf(snap, st);
  const cur = st;
  for (const sel of step.hl(c)) root.querySelectorAll(sel).forEach((el) => el.classList.add('coach-hl'));
  hud.append(panel(snap, cur, title, step.text(c), [
    step.ack ? h('button', { type: 'button', class: 'primary', testid: 'coach-ack', onclick: () => { cur.acked = true; snap.rerender(); } }, step.ack) : null,
    h('button', { type: 'button', class: 'coach-link', testid: 'coach-skip', onclick: () => { cur.idx++; cur.base = snap.log.length; cur.acked = false; save(snap.gameId, cur); snap.rerender(); } }, 'Skip step'),
    exitLink()]));
}

setCoach(coach);
