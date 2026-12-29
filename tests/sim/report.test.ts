import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { GRID_PLAYERS, gatePass, renderReport, runGrid } from '../../sim/report.ts';
import type { GridRow } from '../../sim/report.ts';
import { testContent } from '../helpers.ts';

const row = (scenario: GridRow['scenario'], winRate: number, avgRotations: number): GridRow =>
  ({ players: 4, difficulty: 'beginner', scenario, winRate, avgRotations, pass: false });

test('runGrid returns the 81 cells with numeric fields', () => {
  const rows = runGrid(testContent(), 4, 1);
  assert.equal(rows.length, 81);
  assert.deepEqual([...new Set(rows.map((r) => r.players))], [...GRID_PLAYERS]);
  assert.deepEqual([...new Set(rows.map((r) => r.difficulty))], ['beginner', 'intermediate', 'advanced']);
  assert.deepEqual([...new Set(rows.map((r) => r.scenario))], ['starter', 'full', 'mixed']);
  for (const r of rows) {
    assert.equal(typeof r.winRate, 'number');
    assert.equal(typeof r.avgRotations, 'number');
    assert.equal(r.pass, gatePass(r));
    assert.ok(r.winRate >= 0 && r.winRate <= 1);
  }
});

test('gatePass: starter and full need 40-60% wins and 6-9 rotations; mixed always passes', () => {
  for (const sc of ['starter', 'full'] as const) {
    assert.equal(gatePass(row(sc, 0.5, 7.5)), true);
    assert.equal(gatePass(row(sc, 0.4, 6)), true);
    assert.equal(gatePass(row(sc, 0.6, 9)), true);
    assert.equal(gatePass(row(sc, 0.39, 7)), false);
    assert.equal(gatePass(row(sc, 0.61, 7)), false);
    assert.equal(gatePass(row(sc, 0.5, 5.9)), false);
    assert.equal(gatePass(row(sc, 0.5, 9.1)), false);
  }
  assert.equal(gatePass(row('mixed', 0.05, 10)), true);
});

test('renderReport lists every cell, the metadata, the gate count and mixed warnings', () => {
  const rows = [row('starter', 0.5, 7), row('full', 0.7, 7), row('mixed', 0.2, 8)].map((r) => ({ ...r, pass: gatePass(r) }));
  const md = renderReport(rows, { date: '2026-12-11', games: 100, seed: 5, commit: 'abc1234' });
  assert.match(md, /2026-12-11/);
  assert.match(md, /abc1234/);
  assert.match(md, /Gated cells passing: 1\/2/);
  assert.match(md, /Warning: .*mixed/);
  assert.equal(md.split('\n').filter((l) => /^\| 4 \|/.test(l)).length, 3);
});

test('report CLI rejects a --workers value that is not a positive integer (exit 2)', () => {
  for (const bad of ['0', '-1', '1.5', 'abc']) {
    const r = spawnSync(process.execPath, ['sim/report.ts', '--workers', bad, '--games', '1', '--out', '/nonexistent/never-written.md'], { encoding: 'utf8' });
    assert.equal(r.status, 2, `--workers ${bad}: status ${r.status}`);
    assert.match(r.stderr, /--workers must be a positive integer/);
  }
});
