// Question choice and option order (spec §7). Pure: no database, no clock.
import { randomInt } from 'node:crypto';
import type { QuizBank, QuizQuestion } from '../content/quiz.ts';
import type { GameState } from '../rules/state.ts';
import type { Content, Tier } from '../rules/types.ts';

export const QUIZ_SECONDS = 90;

/** A uniformly random permutation of 0..3 (crypto Fisher-Yates); `perm[i]` is the original option shown at position i. */
export function drawPerm(): number[] {
  const perm = [0, 1, 2, 3];
  for (let i = 3; i > 0; i--) {
    const j = randomInt(i + 1);
    [perm[i], perm[j]] = [perm[j]!, perm[i]!];
  }
  return perm;
}

/** The options in the stored order, and where the correct one landed. */
export function permutedOptions(q: QuizQuestion, perm: readonly number[]): { options: string[]; right: number } {
  return { options: perm.map((k) => q.options[k]!), right: perm.indexOf(q.answer) };
}

const pick = <T>(xs: T[]): T | undefined => xs.length === 0 ? undefined : xs[randomInt(xs.length)];

/**
 * A concept of a random card in the seat's hand that has an unseen question at the game's level;
 * else any concept in the seat's deck; else any unseen question at the level; else any question at the level.
 */
export function chooseQuestion(bank: QuizBank, content: Content, state: GameState, seat: number, level: Tier, seen: ReadonlySet<string>): QuizQuestion | undefined {
  const s = state.seats[seat];
  const fresh = (concept: string): QuizQuestion[] => (bank.byConcept.get(concept) ?? []).filter((q) => q.level === level && !seen.has(q.id));
  const conceptOf = (defId: string): string | undefined => content.cards.get(defId)?.concept;
  if (s) {
    const fromHand = s.hand.map((c) => conceptOf(c.defId)).filter((k): k is string => k !== undefined && fresh(k).length > 0);
    const handConcept = pick(fromHand);
    if (handConcept) return pick(fresh(handConcept));
    const deckConcepts = [...new Set([...s.hand, ...s.deck, ...s.discard].map((c) => conceptOf(c.defId)).filter((k): k is string => k !== undefined && fresh(k).length > 0))];
    const deckConcept = pick(deckConcepts);
    if (deckConcept) return pick(fresh(deckConcept));
  }
  const all = [...bank.byId.values()].filter((q) => q.level === level);
  return pick(all.filter((q) => !seen.has(q.id))) ?? pick(all);
}
