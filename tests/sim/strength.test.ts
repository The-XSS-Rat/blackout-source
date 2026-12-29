import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadContent } from '../../src/content/load.ts';
import { cellSeed, runGrid, runGridParallel, setGridFilter } from '../../sim/report.ts';
import { botStrength, runGame, STRENGTH_MIN } from '../../sim/simulate.ts';

test('botStrength: heuristic bots beat random bots at least 70% on both sides (200 games each)', () => {
  const r = botStrength(loadContent('content'), 200, 77);
  assert.ok(r.players >= STRENGTH_MIN, `players ${r.players}`);
  assert.ok(r.gm >= STRENGTH_MIN, `gm ${r.gm}`);
});

test('random bots finish whole games without a rejected action', () => {
  const content = loadContent('content');
  for (let i = 0; i < 6; i++) {
    const r = runGame(content, { players: 2 + i, difficulty: 'intermediate', seed: 5 + i, scenario: 'starter', playerBrain: i % 2 ? 'random' : 'heuristic', gmBrain: i % 2 ? 'heuristic' : 'random' });
    assert.ok(r.winner === 'players' || r.winner === 'gm');
  }
});

test('runGridParallel with 1 and 3 workers equals runGrid on 4 cells', async () => {
  setGridFilter({ players: [2, 3], tiers: ['intermediate'], scenarios: ['starter', 'mixed'] });
  try {
    const content = loadContent('content');
    const serial = runGrid(content, 3, 11);
    assert.equal(serial.length, 4);
    for (const w of [1, 3]) assert.deepEqual(await runGridParallel('content', 3, 11, w), serial, `${w} workers`);
    assert.notEqual(cellSeed(11, 0), cellSeed(11, 1));
  } finally {
    setGridFilter({});
  }
});
