// Passive effects: what a hero passive, equipped gear and installed infrastructure give their owner.
// Effects are summed into a Passives value; fix bonuses are frozen onto the fix as mods when it is queued.
import { turnStars } from './economy.ts';
import type { Mod, GameState } from './state.ts';
import { colourOf } from './types.ts';
import type { CardDef, Content, Domain, Effect } from './types.ts';
import type { GameView } from './views.ts';

export interface Passives {
  fixPower: (d: Domain) => number;
  dmg: (d: Domain) => number;
  snagPower: (d: Domain) => number;
  costMinus: (card: CardDef) => number;
  draw: number;
  income: number;
  handLimit: number;
  duration: number;
  heal: number;
}

const forDomain = (effects: Effect[], e: 'fixPower' | 'dmg' | 'snagPower', d: Domain): number =>
  effects.reduce((sum, x) => (x.e === e && (x.domain === undefined || x.domain === d) ? sum + x.n : sum), 0);

const flat = (effects: Effect[], e: 'draw' | 'income' | 'handLimit' | 'duration' | 'heal'): number =>
  effects.reduce((sum, x) => (x.e === e ? sum + x.n : sum), 0);

export function passivesOf(effects: Effect[]): Passives {
  return {
    fixPower: (d) => forDomain(effects, 'fixPower', d),
    dmg: (d) => forDomain(effects, 'dmg', d),
    snagPower: (d) => forDomain(effects, 'snagPower', d),
    costMinus: (card) => effects.reduce((sum, x) => {
      if (x.e !== 'cost') return sum;
      if (x.domain !== undefined && colourOf(card) !== x.domain) return sum;
      if (x.kind !== undefined && card.kind !== x.kind) return sum;
      return sum + x.n;
    }, 0),
    draw: flat(effects, 'draw'),
    income: flat(effects, 'income'),
    handLimit: flat(effects, 'handLimit'),
    duration: flat(effects, 'duration'),
    heal: flat(effects, 'heal'),
  };
}

// The effects printed on a list of equipped gear or installed infrastructure.
function cardEffects(cards: { defId: string }[], content: Pick<Content, 'cards'>): Effect[] {
  const out: Effect[] = [];
  for (const c of cards) {
    const def = content.cards.get(c.defId);
    if (def && (def.kind === 'gear' || def.kind === 'infrastructure')) out.push(...def.effects);
  }
  return out;
}

const heroEffects = (hero: string, content: Pick<Content, 'heroes'>): Effect[] => content.heroes.get(hero)?.passive ?? [];

// A seat's passives split by source, so a fix can carry one mod per source kind.
export function seatSources(s: GameState, seat: number, content: Content): { hero: Passives; gear: Passives } {
  const x = s.seats[seat]!;
  return { hero: passivesOf(heroEffects(x.hero, content)), gear: passivesOf(cardEffects(x.gear, content)) };
}

// Hero passive plus equipped gear.
export function seatPassives(s: GameState, seat: number, content: Content): Passives {
  const x = s.seats[seat]!;
  return passivesOf([...heroEffects(x.hero, content), ...cardEffects(x.gear, content)]);
}

// GM hero passive plus installed infrastructure.
export function gmPassives(s: GameState, content: Content): Passives {
  return passivesOf([...heroEffects(s.gm.hero, content), ...cardEffects(s.gm.infra, content)]);
}

// What a card costs after the owner's passives; never below 0.
export function costFor(card: CardDef, p: Passives): number {
  return Math.max(0, card.cost - p.costMinus(card));
}

// The mods a new fix carries: the seat's fixPower / dmg passives for the card's domain, frozen now.
export function freezeMods(s: GameState, seat: number, domain: Domain, content: Content): Mod[] {
  const { hero, gear } = seatSources(s, seat, content);
  const mods: Mod[] = [];
  for (const [src, p] of [['hero', hero], ['gear', gear]] as const) {
    const fixPower = p.fixPower(domain);
    const dmg = p.dmg(domain);
    if (fixPower !== 0 || dmg !== 0) mods.push({ src, ...(fixPower !== 0 ? { fixPower } : {}), ...(dmg !== 0 ? { dmg } : {}) });
  }
  return mods;
}

export const sumMods = (mods: Mod[]): { fixPower: number; dmg: number } => ({
  fixPower: mods.reduce((n, m) => n + (m.fixPower ?? 0), 0),
  dmg: mods.reduce((n, m) => n + (m.dmg ?? 0), 0),
});

/** The stars a player's next turn starts with, from the player's own view. */
export function nextTurnStars(v: GameView, content: Pick<Content, 'heroes' | 'cards' | 'balance'>): number {
  const me = v.me;
  const seat = v.seats.find((x) => x.seat === me?.seat);
  if (!me || !seat) return 0;
  const waiting = v.phase === 'player_turn' && !me.began && v.turnOrder.indexOf(me.seat) >= v.turnOrder.indexOf(v.turnSeat ?? -1);
  const income = passivesOf([...heroEffects(seat.hero ?? '', content), ...cardEffects(seat.gear ?? [], content)]).income;
  return Math.min(content.balance.playerStarCap, turnStars(v.rotation + (waiting ? 0 : 1), content.balance, v.lesson) + income + me.bonusStars);
}
