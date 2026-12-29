// Sign-in, callsign, home (my games, new game, admin: all games) and the join page.
import { h } from './dom.ts';
import type { Child } from './dom.ts';
import { api, errMsg, errText, eur, getClaudeBudget, setClaudeCaps } from './api.ts';
import type { ClaudeBudget } from './api.ts';
import { claudeReady, setClaudeReady } from './claude.ts';
import { lessonsPanel } from './lessons.ts';
import { content } from './content.ts';
import { heroCard, ZONE_LABEL } from './cards.ts';
import { icon } from './icons.ts';
import type { IconName } from './icons.ts';
import { errorLine, inviteForm, toast } from './ui.ts';
import { plainBar, topBar } from './nav.ts';
import { ladderNote, loginHelp } from './ladder.ts';
import { guideButton } from './tutorial.ts';
import { deckSelect, fetchDecks, legalDecks, refillDeckSelects } from './deckpick.ts';
import type { DeckRow } from './deckpick.ts';
import type { HeroDef } from '../rules/types.ts';

export interface Me { callsign: string | null; roles: string[]; csrf: string; mailAlerts?: boolean; mailAvailable?: boolean }
export type Nav = (path: string, replace?: boolean) => void;


export function signInScreen(next: string): HTMLElement {
  return h('main', { class: 'wrap narrow hero-screen' },
    plainBar(),
    h('p', { class: 'tagline' }, 'Team up. Find the fault. Bring the network back.'),
    h('div', { class: 'feature-row' },
      feature('wrench', 'Fix', 'Play cards on glowing sites'),
      feature('users', 'Team up', 'Trade cards, build combos'),
      feature('gem', 'Find the Gem', 'Diagnose, then repair')),
    h('a', { class: 'button primary huge', testid: 'sign-in', href: `/auth/login?next=${encodeURIComponent(next)}` }, icon('play', { size: 20 }), 'Sign in to play'),
    loginHelp(),
    h('p', { class: 'hint' }, h('a', { href: '/help', 'data-nav': true, testid: 'how-to-play' }, 'How to play')),
    ladderNote());
}

function feature(ic: IconName, title: string, text: string): HTMLElement {
  return h('div', { class: 'feature' }, h('span', { class: 'feature-ic' }, icon(ic, { size: 22 })), h('b', null, title), h('span', null, text));
}

export function callsignScreen(done: () => void): HTMLElement {
  const err = errorLine(null);
  const input = h('input', { type: 'text', id: 'callsign', testid: 'callsign-input', minlength: 3, maxlength: 16, autocomplete: 'off', required: true, placeholder: 'e.g. NightOwl' });
  const form = h('form', { class: 'panel', onsubmit: (e: Event) => {
    e.preventDefault();
    void (async () => {
      const r = await api('POST', '/api/me/callsign', { callsign: input.value.trim() });
      if (!r.ok) { err.textContent = errText(r.error); return; }
      done();
    })();
  } }, h('label', null, 'Pick your callsign (3–16 letters or digits)', input), err, h('button', { class: 'primary huge', testid: 'callsign-save', type: 'submit' }, 'Let’s go'));
  return h('main', { class: 'wrap narrow hero-screen' }, plainBar(), h('h1', null, 'Welcome, operator'), form);
}

interface GameRow {
  gameId: string; type: string; status: string; role: string; seats: number; bots?: number; maxSeats: number; rotation: number;
  roundCap?: number; difficulty?: string; gmBot?: boolean; myTurn?: boolean;
}
interface AdminRow { gameId: string; type: string; status: string; seats: number; bots: number; maxSeats: number; rotation: number; roundCap: number; difficulty: string; gm: string | null; gmBot: boolean; createdAt: string; gmMissed?: number; gmMissedAlert?: boolean }

const STATUS_LABEL: Record<string, string> = { lobby: 'In lobby', active: 'Playing', paused: 'Paused', ended: 'Finished' };

function gameCard(g: GameRow, extra?: Child): HTMLElement {
  return h('li', { class: `game-card st-${g.status} ${g.myTurn ? 'my-turn' : ''}`, testid: 'game-row' },
    h('a', { href: `/play/${g.gameId}`, 'data-nav': true, testid: 'game-link', class: 'game-link' },
      h('span', { class: `role-ic ${g.role}` }, icon(g.role === 'gm' ? 'master' : 'wrench', { size: 22 })),
      h('span', { class: 'gc-main' },
        h('b', null, g.role === 'gm' ? 'You are the Game Master' : g.gmBot ? 'You vs the bot GM' : 'You are a player'),
        h('span', { class: 'gc-meta' },
          h('span', { class: `pill st-${g.status}` }, STATUS_LABEL[g.status] ?? g.status),
          h('span', null, icon('users', { size: 13 }), ` ${g.seats}/${g.maxSeats}`),
          g.bots ? h('span', null, icon('bot', { size: 13 }), ` ${g.bots}`) : null,
          g.rotation && g.roundCap ? h('span', null, icon('clock', { size: 13 }), ` round ${g.rotation}/${g.roundCap}`) : null,
          g.difficulty ? h('span', null, g.difficulty) : null)),
      g.myTurn ? h('span', { class: 'your-turn' }, 'Your turn!') : h('span', { class: 'go' }, icon('play', { size: 16 }))),
    extra ?? null);
}

export function lobbyScreen(me: Me, nav: Nav, onSignOut: () => void): HTMLElement {
  const root = h('main', { class: 'wrap home', testid: 'lobby-screen' });
  const canCreate = me.roles.includes('coach') || me.roles.includes('admin');
  const isAdmin = me.roles.includes('admin');
  let tab: 'mine' | 'new' | 'all' = 'mine';
  const body = h('div', { class: 'home-body' });
  const tabs = h('nav', { class: 'tabs big' });
  const draw = (): void => {
    tabs.replaceChildren(...[
      tabBtn('mine', 'layers', 'My games'),
      canCreate ? tabBtn('new', 'plus', 'New game') : null,
      isAdmin ? tabBtn('all', 'master', 'All games') : null].filter((x): x is HTMLElement => x !== null));
    if (tab === 'mine') body.replaceChildren(myGames(nav, canCreate, () => { tab = 'new'; draw(); }));
    else if (tab === 'new') body.replaceChildren(newGame(nav, isAdmin));
    else body.replaceChildren(allGames());
  };
  const tabBtn = (id: typeof tab, ic: IconName, label: string): HTMLElement =>
    h('button', { type: 'button', class: tab === id ? 'on' : '', testid: `home-${id}`, onclick: () => { tab = id; draw(); } }, icon(ic, { size: 16 }), label);
  root.append(...[topBar(me, 'games', onSignOut), guideButton(), mailAlerts(me), tabs, body, ladderNote()].filter((x): x is HTMLElement => x !== null));
  draw();
  return root;
}

/** Opt-in e-mail alerts for async games. On: a quick trip through Keycloak (it holds the address; Blackout stores none). Off: one call. */
function mailAlerts(me: Me): HTMLElement | null {
  if (!me.mailAvailable) return null;
  const row = h('div', { class: 'mail-alerts', testid: 'mail-alerts' });
  const draw = (): void => {
    row.replaceChildren(icon('mail', { size: 15 }), h('span', null, me.mailAlerts
      ? ' E-mail alerts are on: you get an e-mail when it is your turn in an async game, or when your lobby is full. '
      : ' E-mail alerts are off. Turn them on to hear when it is your turn in an async game. '),
    me.mailAlerts
      ? h('button', { type: 'button', testid: 'mail-off', onclick: () => {
        void api('POST', '/api/me/mail', { on: false }).then((r) => { if (!r.ok) toast(errText(r.error), 'error'); else { me.mailAlerts = false; toast('E-mail alerts off'); draw(); } });
      } }, 'Turn off')
      : h('a', { class: 'button', testid: 'mail-on', href: '/auth/login?mail=on&next=/', title: 'Uses the e-mail address on your XSS Rat account' }, 'Turn on'));
  };
  draw();
  return row;
}

function myGames(nav: Nav, canCreate: boolean, toNew: () => void): HTMLElement {
  const list = h('ul', { class: 'games', testid: 'games' }, h('li', { class: 'hint' }, 'Loading…'));
  void api<GameRow[]>('GET', '/api/games').then((r) => {
    if (!r.ok) { list.replaceChildren(h('li', { class: 'error' }, errText(r.error))); return; }
    if (r.data.length === 0) {
      list.replaceChildren(h('li', { class: 'empty-state' }, icon('layers', { size: 36 }),
        h('p', null, canCreate ? 'No games yet.' : 'No games yet. Ask your coach for an invite link.'),
        canCreate ? h('button', { class: 'primary', onclick: toNew }, icon('plus', { size: 16 }), 'Start one') : null));
      return;
    }
    const order = (g: GameRow): number => (g.myTurn ? 0 : g.status === 'active' ? 1 : g.status === 'lobby' ? 2 : g.status === 'paused' ? 3 : 4);
    list.replaceChildren(...[...r.data].sort((a, b) => order(a) - order(b)).map((g) => gameCard(g,
      g.role === 'gm' && g.status !== 'ended' ? h('details', { class: 'gc-invite' }, h('summary', null, icon('link', { size: 14 }), ' Invite'), inviteForm(g.gameId)) : null)));
  });
  void nav;
  return h('section', null, list);
}

const MODES = {
  play: { ic: 'wrench' as IconName, title: 'Play vs bots', text: 'You repair the network with bot teammates. A bot runs the outage. Quick turns.' },
  host: { ic: 'master' as IconName, title: 'Host a game', text: 'You are the Game Master. Invite people, fill gaps with bots.' },
};

function newGame(nav: Nav, isAdmin: boolean): HTMLElement {
  const err = errorLine(null);
  const gmHeroes = [...content.heroes.values()].filter((x) => x.side === 'gm' && content.starters.gm[x.id]);
  const playerHeroes = [...content.heroes.values()].filter((x) => x.side === 'player' && content.starters.player[x.id]);
  const st = {
    mode: 'play' as 'play' | 'host', type: 'open', seats: 3, bots: 2, difficulty: 'beginner', cap: 8, minutes: 5, gmHero: gmHeroes[0]?.id ?? '',
    hero: playerHeroes[0]?.id ?? '', deck: '', gmDeck: '', gem: '', gmMode: 'manual', skill: 'normal', quiz: true, autopilot: false, moreOpen: false, claudeGm: false, claudePlayers: false, gmStarter: true, async: false,
  };
  const root = h('section', { class: 'new-game', testid: 'new-game' });
  // My own decks: loaded once, and the selects are refilled in place when they arrive (no redraw: a half-typed form stays as it is).
  let decks: DeckRow[] | null = null;
  void fetchDecks().then((d) => { decks = d; refillDeckSelects(root, d); });

  const draw = (): void => {
    const segm = <T extends string | number | boolean>(label: string, ic: IconName, cur: T, opts: [T, string][], set: (v: T) => void, testid?: string): HTMLElement =>
      h('div', { class: 'setting', testid }, h('span', { class: 'setting-label' }, icon(ic, { size: 15 }), label),
        h('div', { class: 'seg' }, opts.map(([v, t]) => h('button', { type: 'button', class: v === cur ? 'on' : '', testid: testid ? `${testid}-${String(v)}` : undefined, onclick: () => { set(v); draw(); } }, t))));
    const stepper = (label: string, ic: IconName, val: number, min: number, max: number, set: (v: number) => void, testid: string): HTMLElement => {
      const input = h('input', { type: 'number', min, max, value: val, testid, id: testid, 'aria-label': label });
      input.addEventListener('change', () => { set(Math.max(min, Math.min(max, Number(input.value) || min))); draw(); });
      return h('div', { class: 'setting' }, h('span', { class: 'setting-label' }, icon(ic, { size: 15 }), label),
        h('div', { class: 'stepper' },
          h('button', { type: 'button', 'aria-label': `Fewer ${label}`, disabled: val <= min, onclick: () => { set(val - 1); draw(); } }, icon('minus', { size: 14 })),
          input,
          h('button', { type: 'button', 'aria-label': `More ${label}`, disabled: val >= max, onclick: () => { set(val + 1); draw(); } }, icon('plus', { size: 14 }))));
    };
    const maxSeats = st.type === 'member' ? 5 : 20;
    st.seats = Math.min(st.seats, maxSeats);
    st.bots = Math.min(st.bots, st.seats - (st.mode === 'play' ? 1 : 0));
    if (st.mode === 'play') st.bots = Math.max(st.bots, 1);

    const modeTiles = h('div', { class: 'mode-tiles' }, (['play', 'host'] as const).map((m) => h('button', {
      type: 'button', class: `mode-tile ${st.mode === m ? 'on' : ''}`, testid: `mode-${m}`,
      onclick: () => {
        st.mode = m;
        if (m === 'play') { st.minutes = 5; st.bots = Math.max(1, st.seats - 1); } else { st.minutes = 1440; st.bots = 0; st.seats = 4; }
        draw();
      },
    }, h('span', { class: 'mode-ic' }, icon(MODES[m].ic, { size: 30 })), h('b', null, MODES[m].title), h('span', null, MODES[m].text))));

    const heroPick = st.mode === 'play' ? h('div', { class: 'pick-row' }, h('span', { class: 'setting-label' }, icon('user', { size: 15 }), 'Your hero'),
      h('div', { class: 'heroes compact' }, playerHeroes.map((x) => h('button', {
        type: 'button', class: `pick ${st.hero === x.id ? 'sel' : ''}`, testid: `ng-hero-${x.id}`, onclick: () => { st.hero = x.id; draw(); },
      }, heroCard(x))))) : null;
    const deckPick = st.mode === 'play' ? h('label', { class: 'setting deck-pick' }, h('span', { class: 'setting-label' }, icon('layers', { size: 15 }), 'Deck'),
      deckSelect('player', decks, st.deck, (v) => { st.deck = v; draw(); }, 'ng-deck'),
      st.deck ? h('span', { class: 'hint small' }, 'This deck’s own hero plays; the hero above is not used.') : null) : null;

    const basics = h('div', { class: 'settings-grid' },
      stepper('Seats', 'users', st.seats, 2, maxSeats, (v) => { st.seats = v; }, 'ng-seats'),
      stepper(st.mode === 'play' ? 'Bot teammates' : 'Bots', 'bot', st.bots, st.mode === 'play' ? 1 : 0, st.seats - (st.mode === 'play' ? 1 : 0), (v) => { st.bots = v; }, 'ng-bots'),
      stepper('Rounds', 'clock', st.cap, 1, 30, (v) => { st.cap = v; }, 'ng-cap'),
      segm('Difficulty', 'sparkle', st.difficulty, [['beginner', 'Easy'], ['intermediate', 'Medium'], ['advanced', 'Hard']], (v) => { st.difficulty = v; }, 'ng-difficulty'));

    // Claude: shown once the server has an API key. In play mode the GM is always a bot; when hosting, only a bot-played GM turn uses it.
    const ready = claudeReady(draw);
    const claude = ready ? h('div', { class: 'settings-grid claude-grid', testid: 'ng-claude' },
      st.mode === 'play' || st.gmMode !== 'manual'
        ? segm('Game Master bot', 'sparkle', st.claudeGm, [[false, 'Built-in'], [true, 'Claude']], (v) => { st.claudeGm = v; }, 'ng-claude-gm') : null,
      segm(st.mode === 'play' ? 'Bot teammates' : 'Bot players', 'sparkle', st.claudePlayers, [[false, 'Built-in'], [true, 'Claude']], (v) => { st.claudePlayers = v; }, 'ng-claude-players'))
      : ready === false && isAdmin ? h('p', { class: 'hint small', testid: 'ng-claude-off' }, icon('sparkle', { size: 13 }), ' Want Claude to play the bots? Add an API key in the All games tab.') : null;

    const timer = h('select', { id: 'ng-timer', testid: 'ng-timer' }, ([[2, '2 minutes'], [5, '5 minutes'], [15, '15 minutes'], [60, '1 hour'], [360, '6 hours'], [1440, '1 day'], [4320, '3 days']] as [number, string][])
      .map(([m, t]) => h('option', { value: m, selected: m === st.minutes }, t)));
    timer.addEventListener('change', () => { st.minutes = Number(timer.value); });
    const hours = h('input', { type: 'number', id: 'ng-hours', testid: 'ng-hours', min: 1, max: 72, value: Math.max(1, Math.round(st.minutes / 60)), 'aria-label': 'Turn length in hours' });
    hours.addEventListener('change', () => { st.minutes = Math.max(1, Math.min(72, Number(hours.value) || 1)) * 60; });
    const gmSel = h('select', { id: 'ng-gm', testid: 'ng-gm' }, gmHeroes.map((x) => h('option', { value: x.id, selected: x.id === st.gmHero }, x.name)));
    gmSel.addEventListener('change', () => { st.gmHero = gmSel.value; });
    const gemSel = h('select', { id: 'ng-gem', testid: 'ng-gem' }, [['', 'Random'], ...(['access', 'distribution', 'core'] as const).map((z) => [z, ZONE_LABEL[z]!])].map(([v, t]) => h('option', { value: v, selected: v === st.gem }, t)));
    gemSel.addEventListener('change', () => { st.gem = gemSel.value; });

    const more = h('details', { class: 'more-settings', testid: 'ng-more', open: st.moreOpen }, h('summary', { testid: 'ng-more-toggle' }, icon('gear', { size: 15 }), ' More settings'),
      h('div', { class: 'settings-grid' },
        segm('Who can join', 'link', st.type, [['open', 'Anyone'], ['member', 'Members']], (v) => { st.type = v; st.gmStarter = v === 'open'; }, 'ng-type'),
        h('label', { class: 'setting' }, h('span', { class: 'setting-label' }, icon('clock', { size: 15 }), 'Turn timer'), timer),
        h('label', { class: 'setting' }, h('span', { class: 'setting-label' }, icon('clock', { size: 15 }), 'or hours'), hours),
        segm('Bot skill', 'bot', st.skill, [['easy', 'Easy'], ['normal', 'Normal'], ['hard', 'Hard']], (v) => { st.skill = v; }, 'ng-skill'),
        segm('Quiz each turn', 'sparkle', st.quiz, [[true, 'On'], [false, 'Off']], (v) => { st.quiz = v; }, 'ng-quiz'),
        segm('Late players', 'user', st.autopilot, [[false, 'Skip'], [true, 'Bot plays']], (v) => { st.autopilot = v; }, 'ng-autopilot'),
        st.mode === 'host' ? segm('Async game (e-mail alerts)', 'mail', st.async, [[false, 'Off'], [true, 'On']], (v) => { st.async = v; if (v && st.minutes < 60) st.minutes = 1440; }, 'ng-async') : null,
        st.mode === 'host' && st.async ? h('p', { class: 'hint small', testid: 'ng-async-hint' }, 'Players who turned on e-mail alerts get one when their turn starts; you get one when the lobby is full. Start the game whenever you like.') : null,
        st.mode === 'host' ? segm('Game Master', 'master', st.gmMode, [['manual', 'Me'], ['late', 'Bot if I’m late'], ['auto', 'Bot']], (v) => { st.gmMode = v; }, 'ng-gmmode') : null,
        h('label', { class: 'setting' }, h('span', { class: 'setting-label' }, icon('master', { size: 15 }), 'GM hero'), gmSel),
        st.mode === 'host' ? segm('GM uses the starter deck', 'layers', st.gmStarter, [[true, 'On'], [false, 'Off']], (v) => { st.gmStarter = v; }, 'ng-gm-starter') : null,
        st.mode === 'host' && !st.gmStarter ? h('label', { class: 'setting' }, h('span', { class: 'setting-label' }, icon('layers', { size: 15 }), 'GM deck'),
          deckSelect('gm', decks, st.gmDeck, (v) => { st.gmDeck = v; }, 'ng-gm-deck')) : null,
        st.mode === 'host' ? h('label', { class: 'setting' }, h('span', { class: 'setting-label' }, icon('gem', { size: 15 }), 'Gem zone'), gemSel) : null));

    more.addEventListener('toggle', () => { st.moreOpen = (more as HTMLDetailsElement).open; });
    const go = h('button', { class: 'primary huge glow', type: 'button', testid: 'ng-create', onclick: () => { void create(); } },
      icon('play', { size: 20 }), st.mode === 'play' ? 'Play now' : 'Create game');
    root.replaceChildren(...[modeTiles, heroPick, deckPick, basics, claude, more, err, go].filter((x): x is HTMLElement => x !== null));
  };

  const create = async (): Promise<void> => {
    err.textContent = '';
    const body: Record<string, unknown> = {
      type: st.type, maxSeats: st.seats, difficulty: st.difficulty, roundCap: st.cap, turnMinutes: st.minutes,
      mode: st.mode, bots: st.bots,
      settings: {
        botSkill: st.skill, quiz: st.quiz, autopilot: st.autopilot, gmMode: st.mode === 'host' ? st.gmMode : 'manual',
        claudeGm: st.claudeGm && (st.mode === 'play' || st.gmMode !== 'manual'), claudePlayers: st.claudePlayers, gmStarter: st.gmStarter, async: st.mode === 'host' && st.async,
      },
    };
    if (st.mode === 'host' && st.gmDeck && !st.gmStarter) body.gmDeckId = st.gmDeck; else body.gmHero = st.gmHero;
    if (st.mode === 'play') { if (st.deck) body.deckId = st.deck; else body.hero = st.hero; body.start = true; }
    if (st.gem && st.mode === 'host') body.gemZone = st.gem;
    const r = await api<{ gameId: string }>('POST', '/api/games', body);
    if (!r.ok) { err.textContent = r.error === 'bad_body' || r.error === 'bad_config' ? 'Those settings are not allowed. Check seats, rounds and timer.' : errMsg(r); return; }
    nav(`/play/${r.data.gameId}`);
  };
  draw();
  return root;
}

/** "Hand GM to…": a callsign and a button; the server checks the target (admin or coach, not seated, has not viewed the board). */
function handoverControl(gameId: string, reload: () => void): HTMLElement {
  const input = h('input', { type: 'text', placeholder: 'Hand GM to…', maxlength: '64', testid: 'admin-gm-callsign', 'aria-label': 'Callsign of the new Game Master' }) as HTMLInputElement;
  const go = (): void => {
    const callsign = input.value.trim();
    if (!callsign) return;
    void api('POST', `/api/admin/games/${gameId}/gm`, { callsign }).then((x) => { if (!x.ok) toast(errText(x.error), 'error'); else { toast(`${callsign} is now Game Master`); reload(); } });
  };
  input.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Enter') go(); });
  return h('span', { class: 'gm-handover' }, input, h('button', { testid: 'admin-gm-handover', title: 'Hand the Game Master seat to this callsign', onclick: go }, icon('master', { size: 15 }), 'Hand GM'));
}

function allGames(): HTMLElement {
  const list = h('ul', { class: 'games', testid: 'admin-games' }, h('li', { class: 'hint' }, 'Loading…'));
  const load = (): void => {
    void api<AdminRow[]>('GET', '/api/admin/games').then((r) => {
      if (!r.ok) { list.replaceChildren(h('li', { class: 'error' }, errText(r.error))); return; }
      if (r.data.length === 0) { list.replaceChildren(h('li', { class: 'hint' }, 'No games yet.')); return; }
      list.replaceChildren(...r.data.map((g) => h('li', { class: `game-card admin st-${g.status}`, testid: 'admin-game' },
        h('div', { class: 'game-link' },
          h('span', { class: 'role-ic' }, icon(g.gmBot ? 'bot' : 'master', { size: 20 })),
          h('span', { class: 'gc-main' },
            h('b', null, `GM ${g.gm ?? '?'}${g.gmBot ? ' (bot)' : ''}`),
            h('span', { class: 'gc-meta' },
              h('span', { class: `pill st-${g.status}` }, STATUS_LABEL[g.status] ?? g.status),
              h('span', null, icon('users', { size: 13 }), ` ${g.seats}/${g.maxSeats}`),
              h('span', null, icon('bot', { size: 13 }), ` ${g.bots}`),
              h('span', null, icon('clock', { size: 13 }), ` ${g.rotation}/${g.roundCap}`),
              h('span', null, g.difficulty),
              h('span', { class: 'dim' }, new Date(g.createdAt).toLocaleDateString()),
              (g.gmMissed ?? 0) > 0 ? h('span', { class: g.gmMissedAlert ? 'pill st-paused' : 'dim', testid: 'admin-gm-missed', title: 'Game Master turns in a row that ran out of time' },
                icon('clock', { size: 13 }), ` ${g.gmMissed} missed GM turn${g.gmMissed === 1 ? '' : 's'}`) : null)),
          h('span', { class: 'admin-actions' },
            g.status !== 'ended' ? handoverControl(g.gameId, load) : null,
            g.status !== 'ended' ? h('button', { testid: 'admin-add-bot', title: 'Add a bot seat', onclick: () => {
              void api('POST', `/api/games/${g.gameId}/bots`, {}).then((x) => { if (!x.ok) toast(errText(x.error), 'error'); else { toast('Bot added'); load(); } });
            } }, icon('bot', { size: 15 }), '+') : null,
            g.status !== 'ended' ? h('button', { class: 'danger', testid: 'admin-end', onclick: () => {
              if (!confirm('End this game now, with no winner?')) return;
              void api('POST', `/api/games/${g.gameId}/end`, {}).then((x) => { if (!x.ok) toast(errText(x.error), 'error'); else load(); });
            } }, icon('power', { size: 15 }), 'End') : null)))));
    });
  };
  load();
  return h('section', null, claudePanel(), lessonsPanel(), h('p', { class: 'hint' }, 'Every game on the server. Public facts only: no hands, no Gem.'), list);
}

interface KeyStatus { configured: boolean; source: 'saved' | 'env' | null; hint: string | null; unreadable: boolean; model: string }

const TEST_ERRORS: Record<string, string> = {
  key_rejected: 'Anthropic rejected this key. Check it in the Claude Console.',
  rate_limited: 'Rate limited by Anthropic. Try again in a minute.',
  unreachable: 'Could not reach api.anthropic.com from the server.',
  claude_error: 'Claude did not answer. Try again later.',
};

/** Admins: Claude spend this month (UTC), the two caps, and a notice when a cap made the built-in bot play instead. */
function budgetBlock(): HTMLElement {
  const root = h('div', { class: 'claude-budget', testid: 'claude-budget' }, h('p', { class: 'hint small' }, 'Loading the budget…'));
  const draw = (b: ClaudeBudget, note?: string): void => {
    const game = h('input', { type: 'number', min: '0', step: '0.01', value: (b.caps.gameCapMicro / 1e6).toFixed(2), testid: 'claude-cap-game', 'aria-label': 'Cap per game in euro' }) as HTMLInputElement;
    const month = h('input', { type: 'number', min: '0', step: '0.01', value: (b.caps.monthCapMicro / 1e6).toFixed(2), testid: 'claude-cap-month', 'aria-label': 'Cap per month in euro' }) as HTMLInputElement;
    const save = async (): Promise<void> => {
      const g = Math.round(Number(game.value) * 1e6), m = Math.round(Number(month.value) * 1e6);
      if (!Number.isFinite(g) || !Number.isFinite(m) || g < 0 || m < 0) { draw(b, 'Enter amounts of 0 or more.'); return; }
      const r = await setClaudeCaps({ gameCapMicro: g, monthCapMicro: m });
      if (r.ok) draw(r.data, 'Caps saved (logged).'); else draw(b, errText(r.error));
    };
    const hit = b.lastHit;
    root.replaceChildren(
      h('p', { testid: 'claude-spend' }, `Spent in ${b.month}: ${eur(b.monthSpendMicro)} of ${eur(b.caps.monthCapMicro)}.`),
      b.games.length ? h('p', { class: 'hint small' }, `Running games: ${b.games.map((x) => `${x.gameId.slice(0, 8)} ${eur(x.spendMicro)}`).join(', ')} (cap ${eur(b.caps.gameCapMicro)} each).`) : '',
      hit ? h('p', { class: 'error small', testid: 'claude-cap-hit' },
        `${hit.kind === 'month' ? 'Month' : 'Game'} cap reached (${hit.at.slice(0, 16).replace('T', ' ')} UTC${hit.gameId ? `, game ${hit.gameId.slice(0, 8)}` : ''}): the built-in bot plays instead of Claude until the cap is raised${hit.kind === 'month' ? ' or the month ends' : ''}.`) : '',
      h('div', { class: 'claude-row' }, h('label', null, 'Per game € ', game), h('label', null, 'Per month € ', month),
        h('button', { testid: 'claude-caps-save', onclick: () => { void save(); } }, 'Save caps')),
      note ? h('p', { class: 'small', testid: 'claude-budget-note' }, note) : '',
    );
  };
  void getClaudeBudget().then((r) => { if (r.ok) draw(r.data); else root.replaceChildren(h('p', { class: 'error small' }, errText(r.error))); });
  return root;
}

/** Admins: the Claude API key bots use. The key is write-only here: the server shows its last four characters, never the key. */
function claudePanel(): HTMLElement {
  const root = h('section', { class: 'panel claude-panel', testid: 'claude-panel' });
  const input = h('input', { type: 'password', autocomplete: 'off', placeholder: 'sk-ant-…', testid: 'claude-key', 'aria-label': 'Claude API key' }) as HTMLInputElement;
  const draw = (k: KeyStatus | null, note?: { text: string; ok: boolean }): void => {
    const state = !k ? 'Loading…'
      : k.source === 'saved' ? `Key saved (…${k.hint}).`
        : k.source === 'env' ? `Using the server's ANTHROPIC_API_KEY (…${k.hint}).`
          : k.unreadable ? 'A key was saved but cannot be read any more (the data key changed). Save it again.'
            : 'No key yet: bots use the built-in brain.';
    const parts: (HTMLElement | null)[] = [
      h('h3', null, icon('sparkle', { size: 16 }), ' Claude plays bots'),
      h('p', { class: 'hint small' }, 'Give Claude an Anthropic API key and hosts can let it play the bot players, the bot Game Master, or both (in each game\'s settings). Calls are billed to this key.'),
      h('p', { class: `claude-state ${k?.configured ? 'ok' : ''}`, testid: 'claude-state' }, k?.configured ? icon('check', { size: 15 }) : null, ' ', state, k?.configured ? h('span', { class: 'dim' }, ` Model: ${k.model}`) : null),
      h('div', { class: 'claude-row' }, input,
        h('button', { class: 'primary', testid: 'claude-save', onclick: () => { void save(); } }, k?.source === 'saved' ? 'Replace key' : 'Save key'),
        k?.configured ? h('button', { testid: 'claude-test', onclick: () => { void test(k); } }, 'Test') : null,
        k?.source === 'saved' ? h('button', { class: 'danger', testid: 'claude-remove', onclick: () => { void remove(); } }, 'Remove') : null),
      note ? h('p', { class: note.ok ? 'ok small' : 'error small', testid: 'claude-note' }, note.text) : null,
      h('p', { class: 'hint small' }, 'Get a key at console.anthropic.com → API keys.'),
      budgetBlock()];
    root.replaceChildren(...parts.filter((x): x is HTMLElement => x !== null));
  };
  const done = (r: Awaited<ReturnType<typeof api<KeyStatus>>>, okText: string): void => {
    if (!r.ok) { draw(null, { text: r.error === 'bad_key' ? 'That does not look like an Anthropic API key (sk-ant-…).' : errText(r.error), ok: false }); void refresh(); return; }
    setClaudeReady(r.data.configured);
    draw(r.data, { text: okText, ok: true });
  };
  const refresh = async (): Promise<void> => { const r = await api<KeyStatus>('GET', '/api/admin/claude'); if (r.ok) { setClaudeReady(r.data.configured); draw(r.data); } };
  const save = async (): Promise<void> => {
    const key = input.value.trim();
    if (!key) { input.focus(); return; }
    const r = await api<KeyStatus>('POST', '/api/admin/claude', { apiKey: key });
    input.value = '';
    done(r, 'Saved. Press Test to check it works.');
  };
  const remove = async (): Promise<void> => {
    if (!confirm('Remove the Claude key? Bots go back to the built-in brain.')) return;
    done(await api<KeyStatus>('POST', '/api/admin/claude/remove', {}), 'Removed.');
  };
  const test = async (k: KeyStatus): Promise<void> => {
    draw(k, { text: 'Asking Claude…', ok: true });
    const r = await api<{ ok: boolean; error?: string }>('POST', '/api/admin/claude/test', {});
    if (!r.ok) { draw(k, { text: errText(r.error), ok: false }); return; }
    draw(k, r.data.ok ? { text: 'Claude answered. All set.', ok: true } : { text: TEST_ERRORS[r.data.error ?? ''] ?? 'Claude did not answer.', ok: false });
  };
  draw(null);
  void refresh();
  return root;
}

/** Where a free account can join. Shown as a link when a members' game refuses it, never opened by itself. */
const MEMBERSHIP_URL = 'https://me.thexssrat.com/membership';
const joinLink = (error: string): HTMLElement | null => (error === 'upgrade_required'
  ? h('a', { href: MEMBERSHIP_URL, target: '_blank', rel: 'noopener noreferrer', testid: 'membership-link' }, 'Become a member') : null);

interface InviteInfo { gameId: string; type: string; gmCallsign: string | null; seatsLeft: number; heroes: Array<{ id: string; name: string; colours: string[]; passiveText: string }> }

export function joinScreen(code: string, nav: Nav): HTMLElement {
  const root = h('main', { class: 'wrap', testid: 'join' }, plainBar(), h('p', null, 'Loading the invite…'));
  void (async () => {
    const r = await api<InviteInfo>('GET', `/api/invites/${encodeURIComponent(code)}`);
    if (!r.ok) {
      root.replaceChildren(plainBar(), h('p', { class: 'error', testid: 'join-error' }, errText(r.error), ' ', joinLink(r.error)), h('a', { href: '/', 'data-nav': true }, 'Back to your games'));
      return;
    }
    const info = r.data;
    const err = errorLine(null);
    let chosen: string | null = null;
    let deckId = '';
    let myDecks: DeckRow[] | null = null;
    const joinBtn = h('button', { class: 'primary huge', testid: 'join-button', disabled: true }, icon('play', { size: 20 }), 'Pick a hero');
    // The button follows the choice: an own deck brings its own hero, otherwise a hero (and its starter deck) is needed.
    const label = (): void => {
      const d = legalDecks(myDecks, 'player').find((x) => x.id === deckId);
      joinBtn.disabled = !d && !chosen;
      const heroName = info.heroes.find((x) => x.id === chosen)?.name;
      joinBtn.replaceChildren(icon('play', { size: 20 }), d ? `Join with ${d.name}` : heroName ? `Join as ${heroName}` : 'Pick a hero');
    };
    const deckSel = deckSelect('player', null, '', (v) => { deckId = v; label(); }, 'join-deck', 'Starter deck of the hero above');
    void fetchDecks().then((d) => { myDecks = d; refillDeckSelects(root, d); });
    const cards = info.heroes.map((x) => {
      const d = content.heroes.get(x.id) as HeroDef | undefined;
      const el = h('button', { type: 'button', class: 'pick', testid: `pick-${x.id}`, 'aria-pressed': 'false', onclick: () => {
        chosen = x.id; label();
        root.querySelectorAll('.pick').forEach((n) => { n.classList.toggle('sel', n === el); n.setAttribute('aria-pressed', String(n === el)); });
      } }, heroCard(d, x.passiveText));
      return el;
    });
    joinBtn.addEventListener('click', () => {
      const d = legalDecks(myDecks, 'player').find((x) => x.id === deckId);
      if (!chosen && !d) return;
      void (async () => {
        err.textContent = '';
        joinBtn.disabled = true;
        const j = await api<{ gameId: string }>('POST', `/api/invites/${encodeURIComponent(code)}/join`, d ? { deckId: d.id } : { hero: chosen });
        if (j.ok) { nav(`/play/${j.data.gameId}`); return; }
        if (j.error === 'already_seated') { nav(`/play/${info.gameId}`); return; }
        err.replaceChildren(errMsg(j), ' ', joinLink(j.error) ?? '');
        joinBtn.disabled = false;
      })();
    });
    root.replaceChildren(
      plainBar(),
      h('div', { class: 'join-info panel', testid: 'join-info' }, icon('master', { size: 20 }),
        h('span', null, `${info.type === 'member' ? 'Members game' : 'Open game'}${info.gmCallsign ? ` run by ${info.gmCallsign}` : ''}`),
        h('span', { class: 'pill' }, `${info.seatsLeft} seat${info.seatsLeft === 1 ? '' : 's'} left`)),
      h('h2', null, 'Choose your hero'), h('div', { class: 'heroes' }, cards),
      h('label', { class: 'setting deck-pick' }, h('span', { class: 'setting-label' }, icon('layers', { size: 15 }), 'Deck'), deckSel,
        h('span', { class: 'hint small' }, 'Pick one of your own decks to play it (it brings its own hero).')), err, joinBtn);
  })();
  return root;
}
