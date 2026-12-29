// Card, hero and balance data, built from content/*.yaml into /content.<hash>.json (see build.mjs).
import type { Balance, CardDef, HeroDef, Recipe } from '../rules/types.ts';

export interface ClientContent {
  cards: Map<string, CardDef>;
  heroes: Map<string, HeroDef>;
  recipes: Recipe[];
  balance: Balance;
  starters: { player: Record<string, string[]>; gm: Record<string, string[]> };
}

export let content: ClientContent;

export async function loadContent(): Promise<void> {
  const url = document.querySelector<HTMLMetaElement>('meta[name="content-url"]')?.content ?? '/content.json';
  const raw = await (await fetch(url)).json() as { cards: CardDef[]; heroes: HeroDef[]; recipes: Recipe[]; balance: Balance; starters: ClientContent['starters'] };
  content = {
    cards: new Map(raw.cards.map((c) => [c.id, c])),
    heroes: new Map(raw.heroes.map((x) => [x.id, x])),
    recipes: raw.recipes, balance: raw.balance, starters: raw.starters,
  };
}
