import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '../../src/server/games.ts';
import { loadQuiz } from '../../src/content/quiz.ts';

test('the content hash covers content/quiz/*.yaml', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bo-hash-'));
  try {
    cpSync('content', dir, { recursive: true });
    const before = contentHash(dir);
    const first = readdirSync(join(dir, 'quiz')).filter((f) => f.endsWith('.yaml')).sort()[0]!;
    appendFileSync(join(dir, 'quiz', first), '\n# edit\n');
    assert.notEqual(contentHash(dir), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a missing quiz directory warns outside production and fails at boot in production', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bo-noquiz-'));
  const env = process.env.NODE_ENV;
  const warn = console.warn; const seen: string[] = [];
  try {
    console.warn = (m: string) => { seen.push(String(m)); };
    process.env.NODE_ENV = 'test';
    assert.equal(loadQuiz(dir).byId.size, 0);
    assert.ok(seen.some((m) => m.includes('quiz')));
    process.env.NODE_ENV = 'production';
    assert.throws(() => loadQuiz(dir), /quiz directory/i);
  } finally { console.warn = warn; if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; rmSync(dir, { recursive: true, force: true }); }
});
