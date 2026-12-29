// The New players guide content (content/tutorial.yaml): lessons with a fixed board and fixed decks. Validated against the real content.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { BoardTemplate, Content, Tier } from '../rules/types.ts';
import { checkBoard } from './schema-boards.ts';
import { isInt, isObj, nonEmpty } from './schema-util.ts';

export interface Lesson {
  id: number; title: string; blurb: string; hero: string; difficulty: Tier; roundCap: number; quiz: boolean;
  gemZone: 'access' | 'distribution' | 'core'; board: BoardTemplate; deck: string[]; gmDeck: string[];
}
export interface TutorialContent { lessons: Lesson[] }

/** Every problem found in the parsed file, or the lessons. Decks may skip the normal size and colour rules, but not use unknown cards. */
export function validateTutorial(raw: unknown, content: Content): { ok: true; tutorial: TutorialContent } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const lessons: Lesson[] = [];
  const list = isObj(raw) && Array.isArray(raw.lessons) ? raw.lessons : (errors.push('tutorial.yaml: lessons must be a list'), []);
  list.forEach((l: unknown, i: number) => {
    const where = `lesson ${isObj(l) && isInt(l.id) ? l.id : i + 1}`;
    const err = (m: string) => errors.push(`${where}: ${m}`);
    if (!isObj(l)) return err('must be an object');
    if (l.id !== i + 1) err(`id must be ${i + 1} (lessons are numbered in order)`);
    for (const k of ['title', 'blurb']) if (!nonEmpty(l[k])) err(`${k} must be a non-empty string`);
    const hero = typeof l.hero === 'string' ? content.heroes.get(l.hero) : undefined;
    if (!hero || hero.side !== 'player') err('hero must be a player hero');
    if (!['beginner', 'intermediate', 'advanced'].includes(l.difficulty as string)) err('bad difficulty');
    if (!isInt(l.roundCap) || l.roundCap < 1 || l.roundCap > 30) err('roundCap must be 1 to 30');
    if (typeof l.quiz !== 'boolean') err('quiz must be true or false');
    if (!['access', 'distribution', 'core'].includes(l.gemZone as string)) err('bad gemZone');
    for (const [key, side] of [['deck', 'player'], ['gmDeck', 'gm']] as const) {
      const d = l[key];
      if (!Array.isArray(d) || d.length < 6) { err(`${key} must be a list of at least 6 cards`); continue; }
      for (const id of d) {
        const c = typeof id === 'string' ? content.cards.get(id) : undefined;
        if (!c) err(`${key}: unknown card '${String(id)}'`);
        else if (c.side !== side) err(`${key}: '${id}' is a ${c.side} card`);
        else if (content.recipes.some((r) => r.result === id)) err(`${key}: '${id}' is a recipe result`);
      }
    }
    const b = isObj(l.board) ? checkBoard({ id: `lesson-${i + 1}`, minPlayers: 1, maxPlayers: 1, ...l.board }, i, errors) : (err('board must be an object'), null);
    if (b && !b.assets.some((a) => a.zone === l.gemZone)) err('gemZone has no asset');
    if (errors.length === 0 && b) lessons.push({ ...(l as unknown as Lesson), board: b });
  });
  return errors.length > 0 ? { ok: false, errors } : { ok: true, tutorial: { lessons } };
}

export function loadTutorial(dir: string, content: Content): TutorialContent {
  const res = validateTutorial(parse(readFileSync(join(dir, 'tutorial.yaml'), 'utf8')), content);
  if (!res.ok) throw new Error(`Invalid tutorial content in ${dir}:\n${res.errors.join('\n')}`);
  return res.tutorial;
}
