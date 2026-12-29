import type { Dice } from './dice.ts';
import { shuffle } from './dice.ts';
import type { CardInstance } from './state.ts';
import { colourOf } from './types.ts';
import type { Content, Tier } from './types.ts';

export type DeckError =
  | 'deck_size' | 'too_many_copies' | 'recipe_result' | 'wrong_side' | 'unknown_card' | 'deck_too_small'
  | 'too_many_rares' | 'too_many_ultras' | 'unknown_hero' | 'off_colour' | 'hero_in_deck';

export const DECK_MIN = 30;
export const DECK_MAX = 40;
export const MAX_COPIES = 3;
export const MAX_RARES = 10;
export const MAX_ULTRAS = 1;

const TIER_RANK: Record<Tier, number> = { beginner: 0, intermediate: 1, advanced: 2 };

// Recipe results never enter a deck. Memoised per content: draw() asks on every call.
const resultCache = new WeakMap<Content, Set<string>>();
const resultIds = (content: Content): Set<string> => {
  let ids = resultCache.get(content);
  if (!ids) {
    ids = new Set(content.recipes.map((r) => r.result));
    resultCache.set(content, ids);
  }
  return ids;
};

// Deck rules (spec 19.1). Returns every problem found, [] when legal. A deck belongs to one hero
// of its side: it may hold cards in the hero's colours plus colourless cards. A hero is never a
// card, so a hero id in the list is its own error.
export function validateDeck(hero: string, deck: string[], side: 'player' | 'gm', content: Content): DeckError[] {
  const found = new Set<DeckError>();
  const heroDef = content.heroes.get(hero);
  if (!heroDef || heroDef.side !== side) found.add('unknown_hero');
  const results = resultIds(content);
  const counts = new Map<string, number>();
  let rares = 0;
  let ultras = 0;
  for (const id of deck) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    const card = content.cards.get(id);
    if (content.heroes.has(id)) { found.add('hero_in_deck'); continue; }
    if (card?.rarity === 'rare') rares++;
    else if (card?.rarity === 'ultra') ultras++;
    if (!card) found.add('unknown_card');
    else if (card.side !== side) found.add('wrong_side');
    if (results.has(id)) found.add('recipe_result');
    if (card && card.side === side && heroDef) {
      const colour = colourOf(card);
      if (colour !== null && !heroDef.colours.includes(colour)) found.add('off_colour');
    }
  }
  if ([...counts.values()].some((n) => n > MAX_COPIES)) found.add('too_many_copies');
  if (rares > MAX_RARES) found.add('too_many_rares');
  if (ultras > MAX_ULTRAS) found.add('too_many_ultras');
  if (deck.length < DECK_MIN || deck.length > DECK_MAX) found.add('deck_size');
  const order: DeckError[] = ['deck_size', 'too_many_copies', 'recipe_result', 'wrong_side', 'unknown_card', 'too_many_rares', 'too_many_ultras', 'unknown_hero', 'off_colour', 'hero_in_deck'];
  return order.filter((e) => found.has(e));
}

// The cards a deck brings into a game: those above the difficulty are left out.
export function deckForGame(
  deck: string[],
  difficulty: Tier,
  content: Content,
): { ok: true; cards: string[] } | { ok: false; error: DeckError } {
  const cards = deck.filter((id) => {
    const card = content.cards.get(id);
    return card !== undefined && TIER_RANK[card.tier] <= TIER_RANK[difficulty];
  });
  if (cards.length < DECK_MIN) return { ok: false, error: 'deck_too_small' };
  return { ok: true, cards };
}

// Draw up to n cards from the deck. When it runs out the discard is shuffled
// into it, leaving recipe results out of the game. Draws fewer if both are empty.
export function draw(deck: CardInstance[], discard: CardInstance[], n: number, dice: Dice, content: Content): CardInstance[] {
  const results = resultIds(content);
  const out: CardInstance[] = [];
  while (out.length < n) {
    if (deck.length === 0) {
      const back = discard.filter((c) => !results.has(c.defId));
      discard.length = 0;
      if (back.length === 0) break;
      deck.push(...shuffle(back, dice));
    }
    out.push(deck.shift()!);
  }
  return out;
}
