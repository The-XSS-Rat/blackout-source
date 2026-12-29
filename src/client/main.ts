// Blackout web client: a small router around the screens. All state comes from the server.
import { api, setCsrf } from './api.ts';
import { h } from './dom.ts';
import { loadContent } from './content.ts';
import { callsignScreen, joinScreen, lobbyScreen, signInScreen } from './screens.ts';
import type { Me } from './screens.ts';
import { heroPickScreen } from './heropick.ts';
import { collectionScreen, decksScreen, packsScreen } from './collection.ts';
import { closeGame, gameScreen, openGame, setRerender, setRoles } from './game.ts';
import { tutorialScreen } from './tutorial.ts';
import { helpScreen } from './help.ts';

const app = document.getElementById('app')!;
let me: Me | null = null;
let current: 'game' | 'other' = 'other';
let heroChecked = false; // the first-sign-in hero pick has been done (or is not needed) for this sign-in

function mount(el: HTMLElement): void {
  // A push that changes nothing visible must not replace the page: a click in flight would be lost.
  if (app.children.length === 1 && app.firstElementChild!.outerHTML === el.outerHTML && !el.querySelector('[data-testid="quiz-timer"]')) return;
  const focus = document.activeElement as HTMLElement | null;
  const id = focus?.id;
  const pos = focus instanceof HTMLInputElement ? focus.selectionStart : null;
  const y = window.scrollY;
  app.replaceChildren(el);
  if (id) {
    const f = document.getElementById(id) as HTMLElement | null;
    if (f) { f.focus(); if (pos !== null && f instanceof HTMLInputElement && f.type === 'text') f.setSelectionRange(pos, pos); }
  }
  window.scrollTo(0, y);
}

function nav(path: string, replace = false): void {
  if (replace) history.replaceState(null, '', path); else history.pushState(null, '', path);
  void route();
}

async function loadMe(): Promise<void> {
  const r = await api<Me>('GET', '/api/me');
  if (r.ok) { me = r.data; setCsrf(me.csrf); } else me = null;
}

function signOutNow(): void {
  void api('POST', '/auth/logout').then((r) => {
    me = null; heroChecked = false;
    const url = r.ok ? (r.data as { endSessionUrl?: string | null }).endSessionUrl : null;
    if (url) location.href = url; else void route();
  });
}

async function route(): Promise<void> {
  closeGame();
  current = 'other';
  const path = location.pathname;
  if (path === '/help') {
    // public: works signed out. A signed-in visitor is only looked up to decide the admin section and the bar; nobody is redirected.
    if (!me) await loadMe();
    if (me) setRoles(me.roles);
    mount(helpScreen(me, signOutNow));
    return;
  }
  if (!me) await loadMe();
  if (!me) { mount(signInScreen(path + location.search)); return; }
  setRoles(me.roles);
  if (me.callsign === null) { mount(callsignScreen(() => { me = null; void route(); })); return; }
  if (!heroChecked && !me.roles.includes('admin')) {
    // design §21.4: a new account picks one hero (and gets its starter deck) before anything else
    const c = await api<{ all: boolean; heroSlots: Record<string, { owned: number }> | null }>('GET', '/api/collection');
    if (c.ok && !c.data.all && c.data.heroSlots && c.data.heroSlots.player!.owned === 0) {
      const signOutNow = (): void => { void api('POST', '/auth/logout').then(() => { me = null; heroChecked = false; void route(); }); };
      mount(heroPickScreen(() => { heroChecked = true; void route(); }, signOutNow));
      return;
    }
    heroChecked = true;
  }
  const play = /^\/play\/([0-9a-f-]{36})$/.exec(path);
  const join = /^\/join\/([A-Za-z0-9_-]+)$/.exec(path);
  if (play) { current = 'game'; openGame(play[1]!); mount(gameScreen()); return; }
  if (join) { mount(joinScreen(join[1]!, nav)); return; }
  const signOut = signOutNow;
  if (path === '/tutorial') { mount(tutorialScreen(me, signOut)); return; }
  if (path === '/collection') { mount(collectionScreen(me, signOut)); return; }
  if (path === '/decks') { mount(decksScreen(me, signOut)); return; }
  if (path === '/packs') { mount(packsScreen(me, signOut)); return; }
  mount(lobbyScreen(me, nav, signOut));
}

setRerender(() => { if (current === 'game') mount(gameScreen()); });

document.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest('a[data-nav]') as HTMLAnchorElement | null;
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  nav(a.getAttribute('href') ?? '/');
});
window.addEventListener('popstate', () => { void route(); });

void (async () => {
  try { await loadContent(); } catch { app.replaceChildren(h('main', { class: 'wrap' }, h('p', { class: 'error' }, 'The game data could not be loaded. Reload the page.'))); return; }
  await route();
})();
