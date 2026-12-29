import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededDice, cryptoDice, shuffle } from '../../src/rules/dice.ts';
import { scriptedDice } from '../helpers.ts';

test('seededDice is deterministic', () => {
  const a = seededDice(42);
  const b = seededDice(42);
  const seqA = Array.from({ length: 100 }, () => a.int(1, 100));
  const seqB = Array.from({ length: 100 }, () => b.int(1, 100));
  assert.deepEqual(seqA, seqB);
});

test('int stays in range', () => {
  const dice = seededDice(7);
  const seen = new Set<number>();
  for (let i = 0; i < 10_000; i++) {
    const v = dice.int(0, 9);
    assert.ok(Number.isInteger(v), `not an integer: ${v}`);
    assert.ok(v >= 0 && v <= 9, `out of range: ${v}`);
    seen.add(v);
  }
  for (let v = 0; v <= 9; v++) assert.ok(seen.has(v), `value ${v} never appeared`);
});

test('cryptoDice stays in range', () => {
  const dice = cryptoDice();
  for (let i = 0; i < 1_000; i++) {
    const v = dice.int(2, 4);
    assert.ok(Number.isInteger(v) && v >= 2 && v <= 4, `out of range: ${v}`);
  }
});

test('shuffle keeps elements', () => {
  const input = Array.from({ length: 20 }, (_, i) => i + 1);
  const snapshot = [...input];
  const out = shuffle(input, seededDice(1));
  assert.deepEqual([...out].sort((x, y) => x - y), input);
  assert.deepEqual(input, snapshot, 'input must be unchanged');
  assert.notDeepEqual(out, input, 'order must differ');
  assert.notStrictEqual(out, input, 'must return a new array');
});

test('scriptedDice rejects out-of-range', () => {
  assert.throws(() => scriptedDice([11]).int(0, 9));
});

test('cryptoDice covers the whole range and handles a single value', () => {
  const dice = cryptoDice();
  const seen = new Set<number>();
  for (let i = 0; i < 2_000; i++) seen.add(dice.int(-2, 3));
  for (let v = -2; v <= 3; v++) assert.ok(seen.has(v), `value ${v} never appeared`);
  assert.equal(dice.int(5, 5), 5);
});

test('cryptoDice rejects draws from the biased tail', () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const draws = [0xffffffff, 0xfffffffe, 4]; // for range 3 the limit is 0xffffffff: only the first is dropped
  let calls = 0;
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: (a: Uint32Array) => { a[0] = draws[calls++]!; return a; } },
  });
  try {
    assert.equal(cryptoDice().int(10, 12), 10 + (0xfffffffe % 3));
    assert.equal(calls, 2, 'the biased draw was retried');
  } finally {
    Object.defineProperty(globalThis, 'crypto', real);
  }
});

test('both dice throw dice range on a bad range', () => {
  for (const dice of [seededDice(1), cryptoDice()]) {
    assert.throws(() => dice.int(5, 4), /dice range/);
    assert.throws(() => dice.int(0.5, 3), /dice range/);
    assert.throws(() => dice.int(1, 3.5), /dice range/);
    assert.throws(() => dice.int(Number.NaN, 3), /dice range/);
    assert.throws(() => dice.int(0, Infinity), /dice range/);
  }
});

test('src/rules imports no node: module', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  for (const f of readdirSync('src/rules')) {
    assert.doesNotMatch(readFileSync(`src/rules/${f}`, 'utf8'), /from ['"]node:/, `${f} imports node:`);
  }
});
