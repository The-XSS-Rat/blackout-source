// The top bar shared by the home and the collection screens: logo, links, the points badge, callsign and sign out.
import { fill, h } from './dom.ts';
import type { Child } from './dom.ts';
import { api } from './api.ts';
import { icon } from './icons.ts';
import { hubLink } from './ladder.ts';
import type { IconName } from './icons.ts';

export interface NavMe { callsign: string | null; roles: string[] }
export interface Points { player: number; gm: number; packPrice: number; recent: Array<{ pool: 'player' | 'gm'; delta: number; reason: string; at: string }> }

export const mayGm = (roles: readonly string[]): boolean => roles.includes('coach') || roles.includes('admin');
export const isAdmin = (roles: readonly string[]): boolean => roles.includes('admin');

export function logo(): HTMLElement {
  return h('div', { class: 'logo' }, h('span', { class: 'logo-mark' }, icon('power', { size: 22 })), h('span', null, 'BLACK', h('b', null, 'OUT')));
}

/** The header of the screens without the main menu (sign-in, callsign, first hero, join, help signed out). */
export function plainBar(...right: Child[]): HTMLElement {
  return h('header', { class: 'home-bar' }, logo(), hubLink(), h('span', { class: 'grow' }), right);
}

export type Section = 'games' | 'collection' | 'decks' | 'packs' | 'help';
const LINKS: Array<[Section, string, string, IconName]> = [
  ['games', '/', 'Games', 'play'], ['collection', '/collection', 'Collection', 'layers'], ['decks', '/decks', 'Decks', 'list'], ['packs', '/packs', 'Packs', 'gem'], ['help', '/help', 'Help', 'info'],
];

const badges = new Set<{ el: HTMLElement; me: NavMe }>();

function fillBadge(el: HTMLElement, me: NavMe, r: Awaited<ReturnType<typeof api<Points>>>): void {
  if (!r.ok) { el.replaceChildren(icon('star', { size: 14 }), '–'); return; }
  fill(el, icon('star', { size: 14 }),
    h('span', { testid: 'points-player', title: 'Player points' }, r.data.player.toLocaleString('en-GB')),
    mayGm(me.roles) ? h('span', { class: 'gm-pts', testid: 'points-gm', title: 'Game Master points' }, icon('master', { size: 13 }), r.data.gm.toLocaleString('en-GB')) : null);
}

/** Re-reads the balance into every badge on the page (after a purchase). */
export function refreshBadges(): void {
  for (const b of [...badges]) if (!b.el.isConnected) badges.delete(b);
  if (badges.size === 0) return;
  void api<Points>('GET', '/api/points').then((r) => { for (const b of badges) if (b.el.isConnected) fillBadge(b.el, b.me, r); });
}

/** The points badge: player points, and GM points for coaches and admins. Fills in when the balance arrives. */
export function pointsBadge(me: NavMe): HTMLElement {
  const el = h('span', { class: 'points-badge', testid: 'points-badge', title: 'Your points' }, icon('star', { size: 14 }), '…');
  void api<Points>('GET', '/api/points').then((r) => { fillBadge(el, me, r); });
  badges.add({ el, me });
  return el;
}

export function topBar(me: NavMe, active: Section, onSignOut: () => void): HTMLElement {
  return h('header', { class: 'home-bar' }, logo(), hubLink(),
    h('nav', { class: 'top-links', 'aria-label': 'Main' }, LINKS.map(([id, href, label, ic]) =>
      h('a', { href, 'data-nav': true, class: id === active ? 'on' : '', testid: `nav-${id}`, 'aria-current': id === active ? 'page' : undefined }, icon(ic, { size: 15 }), label))),
    h('span', { class: 'grow' }), pointsBadge(me),
    h('span', { class: 'who', testid: 'who' }, icon('user', { size: 15 }), me.callsign ?? ''),
    h('button', { class: 'link', onclick: onSignOut }, 'Sign out'));
}
