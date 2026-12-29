// The help page at /help: a short illustrated guide that works signed out. Media comes from the build (__HELP_MEDIA__, hashed names);
// a name that is not in the map renders a neutral placeholder box. The "Claude bots" section is for admins only.
import { h } from './dom.ts';
import type { Child } from './dom.ts';
import { icon } from './icons.ts';
import { plainBar, topBar } from './nav.ts';
import { ladderNote, loginHelp } from './ladder.ts';
import type { NavMe } from './nav.ts';

const MEDIA: Record<string, string> = typeof __HELP_MEDIA__ === 'undefined' ? {} : __HELP_MEDIA__;

function still(name: string, alt: string, cls = ''): HTMLElement {
  const url = MEDIA[`${name}.webp`];
  if (!url) return h('div', { class: `help-ph ${cls}`, 'data-help-missing': `${name}.webp` }, icon('info', { size: 18 }), h('span', null, alt));
  return h('img', { class: cls, src: url, alt, loading: 'lazy', decoding: 'async' });
}

function clip(name: string, label: string): HTMLElement {
  const url = MEDIA[`${name}.mp4`];
  if (!url) return h('div', { class: 'help-ph clip', 'data-help-missing': `${name}.mp4` }, icon('play', { size: 22 }), h('span', null, label));
  const poster = MEDIA[`${name}.webp`];
  return h('video', { src: url, poster, controls: true, muted: true, playsinline: true, preload: 'none', 'aria-label': label });
}

const step = (title: string, name: string, alt: string, text: Child, cls = ''): HTMLElement =>
  h('div', { class: 'help-step' }, h('h3', null, title), still(name, alt, cls), h('p', null, text));

const facts = (rows: Array<[string, Child]>): HTMLElement =>
  h('ul', { class: 'help-keys' }, rows.map(([k, v]) => h('li', null, h('b', null, k), h('span', null, v))));

const fact = (num: string, text: string): HTMLElement => h('div', { class: 'help-fact' }, h('span', { class: 'help-num' }, num), h('small', null, text));

const go = (path: string): HTMLElement => h('a', { href: path, 'data-nav': true }, path);

const section = (id: string, title: string, intro: Child, ...body: Child[]): HTMLElement =>
  h('section', { id, class: 'help-section', testid: `help-${id}` }, h('h2', null, title), h('p', { class: 'help-intro' }, intro), body);

export function helpScreen(me: (NavMe & { csrf?: string }) | null, onSignOut: () => void): HTMLElement {
  const admin = me?.roles.includes('admin') === true;
  const bar = me && me.callsign !== null
    ? topBar(me, 'help', onSignOut)
    : plainBar(me ? null : h('a', { class: 'button', href: '/', 'data-nav': true, testid: 'help-signin' }, 'Sign in'));

  const toc: Array<[string, string]> = [['first-game', 'First game'], ['board', 'The board'], ['cards', 'Cards'], ['round', 'How a round works'], ['collection', 'Collection and decks'], ['host', 'Host a table']];
  if (admin) toc.push(['claude', 'Claude bots']);

  return h('main', { class: 'wrap help', testid: 'help' },
    bar,
    h('div', { class: 'help-hero' },
      h('div', null,
        h('h1', null, 'How to play Blackout'),
        h('p', { class: 'help-lede' }, h('b', null, 'Players'), ' are engineers bringing a country’s network back after a blackout, and they need to find the hidden ', h('b', null, 'Gem'), '. The ', h('b', null, 'Game Master'), ' runs the outage and keeps it dark. Tap a card, tap a glowing site, end your turn.'),
        h('a', { class: 'button primary huge', href: '/tutorial', 'data-nav': true, testid: 'help-lessons' }, icon('play', { size: 20 }), 'Play the lessons')),
      clip('first-turn', 'Recording: a first turn against bots')),
    h('nav', { class: 'help-toc', 'aria-label': 'Sections' }, toc.map(([id, t]) => h('a', { href: `#${id}` }, t))),

    section('first-game', 'Your first game', ['Play against bots: bot teammates and a bot Game Master. The five lessons at ', go('/tutorial'), ' teach the basics first.'],
      h('div', { class: 'help-steps' },
        step('Sign in, pick a hero', 'hero-pick', 'Pick your first hero screen', 'Sign in with your XSS Rat account (automatic if you are already signed in there). A new account picks a callsign and its first hero, which comes with a starter deck.'),
        step('Learn the basics', 'lessons', 'New players guide: the lesson list and the coach panel', 'Five short lessons with a coach that follows your moves.'),
        step('New game', 'new-game', 'New game screen: Play vs bots or Host a game, hero, deck, seats, rounds, difficulty', 'Coaches and admins create games: pick a hero and a deck, then press Play now. Everyone else joins with an invite link. The defaults are 3 seats, 8 rounds, a 5-minute turn timer and Easy difficulty.'),
        step('Answer the question', 'quiz', 'A bonus question with four answers and a timer', 'One quick question per turn. A right answer draws one extra card.'),
        step('Learn why', 'quiz-answer', 'Feedback with the right answer and a short explanation', 'Right or wrong, you see the answer and a short why.'),
        step('Tap a card, tap a target', 'pick-target', 'A check card selected with the sites it can be used on glowing', 'Everything the card can work on lights up. Cards you cannot afford are dimmed. Fixes wait in the Queued row until the round resolves.'),
        step('Watch the round resolve', 'results', 'Round results: each fix with whether it worked, criticals and the faults cleared', 'After the Game Master’s turn, every fix resolves at once.'),
        step('Talk to your team', 'team', 'The Team tab with teammates’ heroes and stars', 'The side panel has Feed, Team, Chat and Combos.'))),

    section('board', 'Reading the board', 'The network runs from the internet edge to the core. Every site starts down, and you bring them back one by one.',
      h('div', { class: 'help-two' }, still('board', 'The game board with four zones and your hand'), facts([
        ['Zones', 'Internet edge, Access, Distribution, Core. You start at the internet edge.'],
        ['Lock', 'The site is not reachable yet. Clear every fault on a neighbour to open the path.'],
        ['Faults bar', 'The faults left on a site. At 0 it is back online and stays online.'],
        ['Blue badge', 'Fixes already queued on that site this round.'],
        ['Yellow badge', 'Snags on that site: they make fixes less likely to work.'],
        ['Gem', 'Hidden. Check cards reveal it; players see it only once someone finds it.'],
        ['Glow', 'A site you can use the chosen card on.']]))),

    section('cards', 'Cards', 'Top left: the card type. Top right: its cost in stars. Bottom: its numbers. Tap the info icon for the full text.',
      facts([
        ['Fix', 'FIX strength against the site’s snags sets your odds. When it works it clears faults, and a critical clears double.'],
        ['Check', 'Shows how bad a site’s snags are, or whether the Gem is there.'],
        ['Resource', 'Pay a little now for more stars at the start of your next turn.'],
        ['Utility', 'Played for an instant effect: draw cards, look at the top of your deck, or give a teammate stars for their next turn.'],
        ['Combo', 'Made in play from matching cards. See the Combos tab.'],
        ['Gear', 'Equip up to 3 gear cards for lasting bonuses; a full set means replacing one.'],
        ['Hero power', 'Each hero has one active power, one button, once per turn.'],
        ['Keywords', 'Probe leaves a monitoring probe (+10 FIX on later fixes there). Chain clears more faults when an earlier same-domain fix worked on that site this round. Hop reaches one link further. Reclaim frees bandwidth worth 2 stars, paid next turn. Bypass ignores the worst snag.']]),
      h('div', { class: 'help-facts' },
        fact('2★', 'in round 1, then 1 more each round, up to 6. Stars refill every turn; unspent ones are lost'), fact('3', 'cards drawn each turn, 4 with a right quiz answer'),
        fact('7', 'cards max in hand at end of turn'), fact('8', 'rounds by default, 1 to 30 when you create the game')),
      h('div', { class: 'help-steps' },
        step('Gear', 'gear', 'The gear slots under the hand', 'Three slots. Gear stays on until replaced.'),
        step('Hero power', 'hero-power', 'The hero power button next to the hand', 'Costs stars; usable once per turn.'))),

    section('round', 'How a round works', 'Every player takes a turn, then the Game Master, then everything resolves at once.',
      h('div', { class: 'help-flow', 'aria-label': 'Round order' }, h('span', null, 'Player 1'), h('i', null, '→'), h('span', null, 'Player 2'), h('i', null, '→'), h('span', null, '…'), h('i', null, '→'), h('span', { class: 'gm' }, 'Game Master'), h('i', null, '→'), h('span', { class: 'res' }, 'Results')),
      h('p', null, 'The Game Master sees every queued fix but not who queued it, and puts snags on sites and setbacks on fixes. Then the server rolls each fix in random order and shows the maths. Some snags carry a keyword: Lock-in ends the good-match bonus, Freeze cancels one queued fix, and a hidden Red Herring takes 15 FIX off every fix on its site. Rollback strips a fix’s bonuses and Blind Spot removes a probe.'),
      h('div', { class: 'help-win' },
        h('div', { class: 'p' }, h('h3', null, 'Players win'), h('p', null, 'when the Gem’s site is back online (0 faults).')),
        h('div', { class: 'g' }, h('h3', null, 'Game Master wins'), h('p', null, 'if the Gem is still dark after the last round.'))),
      h('div', { class: 'help-steps' }, step('Game Master tools', 'gm-tools', 'The Game Master’s snag and tool cards', 'Snags, relapses and Blind Spot go on sites; setbacks and Rollback on queued fixes.'))),

    section('collection', 'Collection, decks and packs', 'Cards and heroes you own live in your collection. Build decks from them and play a deck when you create or join a game.',
      h('div', { class: 'help-two' },
        facts([
          ['Points', 'Each turn you play earns 10, a right quiz answer 5, finishing a game 20 and winning 30. Game Master play earns separate GM points.'],
          ['Packs', ['Spend 1,000 points on a pack at ', go('/packs'), '. Packs are opened, and rolled, on the server.']],
          ['Heroes', 'Your first hero is free. More hero slots unlock after 3 and 8 finished games, per side.'],
          ['Decks', ['Build and save decks at ', go('/decks'), '. A deck must be complete (30 to 40 cards) before you can play it.']]]),
        h('div', { class: 'help-stack' }, still('collection', 'The Collection screen'), still('deck-builder', 'The deck editor on the Decks screen'), still('packs', 'The Packs screen')))),

    section('host', 'Host a table as Game Master', 'Coaches and admins choose Host a game to be the Game Master. Invite people or fill empty seats with bots, then press Start.',
      h('div', { class: 'help-two' }, clip('host', 'Recording: hosting a table and adding bots'), facts([
        ['Add bot', 'Fills an open seat; remove it with its x.'],
        ['Gem zone', 'Pick the zone or leave it random.'],
        ['Settings', 'Who can join, turn timer, bot skill, quiz on or off, late players, Game Master (you, a bot if you are late, or a bot).'],
        ['Starter deck', '“GM uses the starter deck” is on by default for open games and off for member games.'],
        ['Start', 'Needs at least 2 players; bots count.']])),
      h('div', { class: 'help-steps' },
        step('The lobby', 'lobby', 'The table lobby with seats, bots, the Gem picker and settings', 'Seats on the left, settings on the right.'),
        step('The Game Master view', 'gm-view', 'Game Master view of the board with the Gem marked', 'You see the Gem and the whole board. When players finish, your turn starts.'),
        step('Settings in a game', 'settings', 'The Table settings panel', 'The cog in the side panel opens the same settings during a game.'),
        step('Works on a phone', 'phone', 'The game on a phone-sized screen', 'Same game, stacked for one hand.', 'help-phone'),
        ...(admin ? [step('Hand over the seat', 'gm-handover', 'Admin All games tab with the Hand GM control', 'Admins can hand the Game Master seat of an unfinished game to another admin or coach from the All games tab.')] : []))),

    admin ? section('claude', 'Let Claude play the bots', 'Admins can save an Anthropic API key. Claude can then play the bot Game Master, the bot players, or both, chosen per game.',
      h('div', { class: 'help-two' }, clip('claude', 'Recording: saving a Claude key and turning on Claude bots'), facts([
        ['Save', 'All games tab, paste the key, Save. Only the last 4 characters show again; the key is stored encrypted.'],
        ['Test', 'Checks the key with one small call.'],
        ['Turn it on', 'On New game, switch Game Master bot and/or Bot teammates to Claude. Also in a running game’s settings.'],
        ['Budget', 'Spending stops at €1 per game and €20 per month; the admin panel shows usage and lets you change both caps.'],
        ['Fallback', 'If Claude is slow, fails or the cap is reached, the built-in bot takes the turn.']])),
      h('div', { class: 'help-steps' },
        step('The key panel', 'claude-saved', 'Admin All games tab with the Claude key panel', 'Replace or remove the key at any time.'),
        step('Budget caps', 'claude-budget', 'The Claude budget panel with per-game and monthly caps', 'Set the caps and watch this month’s spend.'))) : null,

    h('footer', { class: 'help-foot' }, ladderNote(), me ? null : loginHelp(), h('a', { href: '/', 'data-nav': true }, 'Back to the game')));
}
