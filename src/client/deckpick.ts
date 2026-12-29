// "Which deck?" for a new game or a join: the starter deck (nothing sent) or one of my own legal decks (deckId sent).
import { h } from './dom.ts';
import { api } from './api.ts';
import { content } from './content.ts';

export interface DeckRow {
  id: string; side: 'player' | 'gm'; name: string; hero: string; cards: string[]; isStarter: boolean; valid: boolean; errors: string[]; updatedAt: string;
}

export async function fetchDecks(): Promise<DeckRow[] | null> {
  const r = await api<{ decks: DeckRow[] }>('GET', '/api/decks');
  return r.ok ? r.data.decks : null;
}

/** My own legal decks of a side (starter decks are the default entry, so they are not listed twice). */
export const legalDecks = (decks: DeckRow[] | null, side: 'player' | 'gm'): DeckRow[] => (decks ?? []).filter((d) => d.side === side && d.valid && !d.isStarter);

export const deckLabel = (d: DeckRow): string => `${d.name} · ${content.heroes.get(d.hero)?.name ?? d.hero} · ${d.cards.length} cards`;

/** Fills a deck select; keeps the choice when it is still on offer. */
export function fillDeckSelect(sel: HTMLSelectElement, side: 'player' | 'gm', decks: DeckRow[] | null, starterLabel: string): void {
  const keep = sel.value;
  const opts = [h('option', { value: '' }, starterLabel), ...legalDecks(decks, side).map((d) => h('option', { value: d.id }, deckLabel(d)))];
  sel.replaceChildren(...opts);
  sel.value = opts.some((o) => o.value === keep) ? keep : '';
}

export function deckSelect(side: 'player' | 'gm', decks: DeckRow[] | null, current: string, onChange: (id: string) => void, testid: string, starterLabel = 'Starter deck'): HTMLSelectElement {
  const sel = h('select', { class: 'deck-select', id: testid, testid, 'aria-label': side === 'gm' ? 'Game Master deck' : 'Deck', 'data-side': side, 'data-starter': starterLabel });
  fillDeckSelect(sel, side, decks, starterLabel);
  sel.value = [...sel.options].some((o) => o.value === current) ? current : '';
  sel.addEventListener('change', () => { onChange(sel.value); });
  return sel;
}

/** Repopulates every deck select under `root` once the deck list has arrived. */
export function refillDeckSelects(root: ParentNode, decks: DeckRow[] | null): void {
  root.querySelectorAll<HTMLSelectElement>('select.deck-select').forEach((sel) => { fillDeckSelect(sel, sel.dataset.side === 'gm' ? 'gm' : 'player', decks, sel.dataset.starter ?? 'Starter deck'); });
}
