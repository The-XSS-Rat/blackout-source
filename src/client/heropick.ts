// "Pick a hero" (design §21.4): the first sign-in screen (slot 1) and the unlock-slot picker on the collection page.
// Both post to POST /api/heroes/pick; the server decides whether a slot is free.
import { h } from './dom.ts';
import { api, errText } from './api.ts';
import { content } from './content.ts';
import { heroCard } from './cards.ts';
import { icon } from './icons.ts';
import { errorLine, toast } from './ui.ts';
import { plainBar } from './nav.ts';

type Side = 'player' | 'gm';

/** The heroes of a side that have a starter deck and are not owned yet, each with a Choose button. `onPicked` runs after the server accepted. */
export function heroPicker(side: Side, ownedIds: readonly string[], onPicked: () => void, intro?: string): HTMLElement {
  const err = errorLine(null);
  const heroes = [...content.heroes.values()].filter((x) => x.side === side && content.starters[side][x.id] && !ownedIds.includes(x.id));
  const pick = async (id: string, btn: HTMLButtonElement): Promise<void> => {
    err.textContent = '';
    btn.disabled = true;
    const r = await api('POST', '/api/heroes/pick', { side, hero: id });
    if (!r.ok) { btn.disabled = false; err.textContent = errText(r.error); return; }
    toast(`${content.heroes.get(id)?.name ?? 'Hero'} joined your team`);
    onPicked();
  };
  return h('div', { class: 'hero-picker', testid: 'hero-picker', 'data-side': side },
    intro ? h('p', { class: 'hint' }, intro) : null,
    heroes.length === 0 ? h('p', { class: 'hint' }, 'You already have every hero of this side.') : null,
    h('div', { class: 'heroes' }, heroes.map((x) => {
      const btn = h('button', { type: 'button', class: 'primary', testid: `pick-${x.id}`, onclick: () => { void pick(x.id, btn); } }, icon('play', { size: 15 }), `Choose ${x.name}`);
      return h('div', { class: 'hero-choice' }, heroCard(x), btn);
    })),
    err);
}

/** First sign-in: nothing else is reachable until the player has one hero (and its starter deck). */
export function heroPickScreen(onDone: () => void, onSignOut: () => void): HTMLElement {
  return h('main', { class: 'wrap home', testid: 'hero-pick-screen' },
    plainBar(h('button', { class: 'link', onclick: onSignOut }, 'Sign out')),
    h('h1', null, 'Pick your first hero'),
    heroPicker('player', [], onDone, 'You get this hero’s starter deck. More hero slots unlock after 3 and 8 finished games, so choose the style you want to learn first.'));
}
