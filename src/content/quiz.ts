// Quiz bank: content/quiz/<concept>.yaml. Schema and loader (spec §7).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Tier } from '../rules/types.ts';
import { isInt, isObj, isStr, nonEmpty } from './schema-util.ts';

export interface QuizQuestion {
  id: string;
  concept: string;
  level: Tier;
  text: string;
  options: [string, string, string, string];
  answer: 0 | 1 | 2 | 3;
  explanation: string;
}

/** concept → questions; byId finds one question by its id. */
export interface QuizBank { byConcept: Map<string, QuizQuestion[]>; byId: Map<string, QuizQuestion> }

const LEVELS: readonly string[] = ['beginner', 'intermediate', 'advanced'];
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Validates one parsed concept file; returns the questions or every error found. */
export function validateQuizFile(raw: unknown, file: string): { ok: true; questions: QuizQuestion[] } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const err = (m: string) => errors.push(`${file}: ${m}`);
  if (!isObj(raw)) return { ok: false, errors: [`${file}: expected a mapping`] };
  const concept = raw.concept;
  if (!nonEmpty(concept) || !ID_RE.test(concept)) err('concept must be a lower-case slug');
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) { err('questions must be a non-empty list'); return { ok: false, errors }; }
  const seen = new Set<string>();
  const out: QuizQuestion[] = [];
  raw.questions.forEach((q: unknown, i: number) => {
    const at = `question ${i + 1}`;
    if (!isObj(q)) { err(`${at}: expected a mapping`); return; }
    const id = q.id;
    if (!nonEmpty(id) || !ID_RE.test(id)) { err(`${at}: bad id`); return; }
    if (seen.has(id)) err(`${id}: duplicate id`);
    seen.add(id);
    if (!isStr(q.level) || !LEVELS.includes(q.level)) err(`${id}: level must be beginner, intermediate or advanced`);
    if (!nonEmpty(q.text) || q.text.length > 400) err(`${id}: text missing or over 400 characters`);
    if (!nonEmpty(q.explanation) || q.explanation.length > 800) err(`${id}: explanation missing or over 800 characters`);
    const opts = q.options;
    if (!Array.isArray(opts) || opts.length !== 4 || !opts.every((o) => nonEmpty(o) && o.length <= 200)) err(`${id}: options must be exactly 4 non-empty strings`);
    else if (new Set(opts.map((o: string) => o.trim().toLowerCase())).size !== 4) err(`${id}: options must be distinct`);
    if (!isInt(q.answer) || (q.answer as number) < 0 || (q.answer as number) > 3) err(`${id}: answer must be an index 0 to 3`);
    out.push(q as unknown as QuizQuestion);
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, questions: out.map((q) => ({ ...q, concept: concept as string })) };
}

/** Builds a bank from already-parsed files; ids must be unique across every file. */
export function buildQuizBank(files: { name: string; raw: unknown }[]): QuizBank {
  const errors: string[] = [];
  const bank: QuizBank = { byConcept: new Map(), byId: new Map() };
  for (const f of files) {
    const r = validateQuizFile(f.raw, f.name);
    if (!r.ok) { errors.push(...r.errors); continue; }
    const concept = r.questions[0]!.concept;
    if (f.name !== `${concept}.yaml` && f.name !== concept) errors.push(`${f.name}: file name must match concept "${concept}"`);
    if (bank.byConcept.has(concept)) errors.push(`${f.name}: concept "${concept}" appears twice`);
    bank.byConcept.set(concept, r.questions);
    for (const q of r.questions) {
      if (bank.byId.has(q.id)) errors.push(`${f.name}: id "${q.id}" is already used in another file`);
      bank.byId.set(q.id, q);
    }
  }
  if (errors.length > 0) throw new Error(`Invalid quiz bank:\n${errors.join('\n')}`);
  return bank;
}

export function loadQuiz(contentDir: string): QuizBank {
  const dir = join(contentDir, 'quiz');
  let names: string[] = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort(); } catch {
    const msg = `quiz directory missing: ${dir}`;
    if (process.env.NODE_ENV === 'production') throw new Error(`${msg}; refusing to start without the quiz bank`);
    console.warn(`${msg}; turns will begin without the quiz bonus`);
  }
  return buildQuizBank(names.map((name) => ({ name, raw: parse(readFileSync(join(dir, name), 'utf8')) })));
}
