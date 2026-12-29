import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadContent } from '../../src/content/load.ts';
import { buildQuizBank, loadQuiz, validateQuizFile } from '../../src/content/quiz.ts';

const q = (over: Record<string, unknown> = {}) => ({
  id: 'x-b1', level: 'beginner', text: 'What?', options: ['a', 'b', 'c', 'd'], answer: 1, explanation: 'Because.', ...over,
});
const file = (questions: unknown[]) => ({ concept: 'x', questions });

test('every starter concept has at least 3 questions per level', () => {
  const content = loadContent('content');
  const bank = loadQuiz('content');
  const concepts = new Set<string>();
  for (const side of ['player', 'gm'] as const) {
    for (const deck of Object.values(content.starters[side])) for (const id of deck) concepts.add(content.cards.get(id)!.concept);
  }
  assert.ok(concepts.size > 40);
  for (const c of concepts) {
    const qs = bank.byConcept.get(c);
    assert.ok(qs, `no quiz file for ${c}`);
    for (const level of ['beginner', 'intermediate', 'advanced']) {
      assert.ok(qs.filter((x) => x.level === level).length >= 3, `${c}: fewer than 3 ${level} questions`);
    }
  }
});

test('schema rejects duplicate ids, bad answer index, bad options and bad levels', () => {
  assert.equal(validateQuizFile(file([q()]), 'x.yaml').ok, true);
  const bad = (over: Record<string, unknown>, extra: unknown[] = []) => validateQuizFile(file([q(), ...extra, ...(extra.length ? [] : [q({ id: 'x-b2', ...over })])]), 'x.yaml');
  assert.equal(validateQuizFile(file([q(), q()]), 'x.yaml').ok, false); // duplicate id
  assert.equal(bad({ answer: 4 }).ok, false);
  assert.equal(bad({ answer: -1 }).ok, false);
  assert.equal(bad({ answer: 1.5 }).ok, false);
  assert.equal(bad({ options: ['a', 'b', 'c'] }).ok, false);
  assert.equal(bad({ options: ['a', 'b', 'c', 'C'] }).ok, false); // not distinct
  assert.equal(bad({ level: 'expert' }).ok, false);
  assert.equal(bad({ explanation: '' }).ok, false);
});

test('ids are unique across files and the file name matches the concept', () => {
  const a = { name: 'x.yaml', raw: file([q()]) };
  const b = { name: 'y.yaml', raw: { concept: 'y', questions: [q()] } };
  assert.throws(() => buildQuizBank([a, b]), /already used/);
  assert.throws(() => buildQuizBank([{ name: 'z.yaml', raw: file([q()]) }]), /file name must match/);
  assert.equal(buildQuizBank([a]).byId.size, 1);
});

test('answer length does not give the right answer away', () => {
  const all = [...loadQuiz('content').byId.values()];
  const unique = (pick: (a: number, o: number) => boolean) => all.filter((x) => {
    const a = x.options[x.answer].length;
    return x.options.every((o, i) => i === x.answer || pick(a, o.length));
  }).length / all.length;
  const shortest = unique((a, o) => o > a);
  const longest = unique((a, o) => o < a);
  assert.ok(shortest <= 0.3, `right answer is uniquely shortest in ${(shortest * 100).toFixed(1)} % of questions (max 30 %)`);
  assert.ok(longest <= 0.3, `right answer is uniquely longest in ${(longest * 100).toFixed(1)} % of questions (max 30 %)`);
});
