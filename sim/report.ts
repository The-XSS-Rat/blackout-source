// Balance report (spec 6.3, 19.4): bots play the full grid and the result is written to balance/report.md.
// CLI: node sim/report.ts [--games N] [--seed S] [--workers W] [--content DIR] [--out FILE] [--label TEXT]
//   [--strength-games N (0 = skip)] [--scenario starter,full] [--players 3,5,8] [--tiers intermediate] (filters; --mvp-gate = 35-65 % and 5-10 rotations)
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { loadContent } from '../src/content/load.ts';
import type { Content, Tier } from '../src/rules/types.ts';
import { botStrength, runCell, STRENGTH_MIN } from './simulate.ts';
import type { Scenario } from './simulate.ts';
import type { Job, JobResult } from './gridWorker.ts';

export const GRID_PLAYERS = [2, 3, 4, 5, 6, 8, 12, 16, 20] as const;
export const GRID_TIERS: readonly Tier[] = ['beginner', 'intermediate', 'advanced'];
export const GRID_SCENARIOS: readonly Scenario[] = ['starter', 'full', 'mixed'];
export const MIXED_WARN_BELOW = 0.25;
const CHUNK = 250; // games per worker job
const DEFAULT_GAMES = 10_000;
const MAX_WORKERS = 8;

export interface GridRow {
  players: number; difficulty: Tier; scenario: Scenario; winRate: number; avgRotations: number; pass: boolean;
}
export interface ReportMeta {
  date: string; games: number; seed: number; commit: string; label?: string;
  /** git HEAD the report was made at. */
  head?: string;
  /** Bot strength: win rate of heuristic players vs a random GM, and of the heuristic GM vs random players. */
  strength?: { players: number; gm: number; games: number };
}

// Every cell gets its own block of seeds, so cells do not replay the same dice.
export const cellSeed = (seed: number, cellIndex: number): number => seed + cellIndex * 100_003;

// Gate for starter and full: 40-60 % player wins and 6-9 rotations on average. Mixed is only reported.
let mvpGate = false;
export function gatePass(r: Pick<GridRow, 'scenario' | 'winRate' | 'avgRotations'>): boolean {
  if (r.scenario === 'mixed') return true;
  if (mvpGate) return r.winRate >= 0.35 && r.winRate <= 0.65 && r.avgRotations >= 5 && r.avgRotations <= 10;
  return r.winRate >= 0.4 && r.winRate <= 0.6 && r.avgRotations >= 6 && r.avgRotations <= 9;
}

interface Cell { players: number; difficulty: Tier; scenario: Scenario }
export interface CellFilter { players?: readonly number[]; tiers?: readonly Tier[]; scenarios?: readonly Scenario[] }
let activeFilter: CellFilter = {};
// Narrow the grid to some cells (the CLI filters and the tests use this); {} restores the whole grid.
export function setGridFilter(f: CellFilter): void { activeFilter = f; }
function cells(): Cell[] {
  const out: Cell[] = [];
  const f = activeFilter;
  for (const players of f.players ?? GRID_PLAYERS) for (const difficulty of f.tiers ?? GRID_TIERS) for (const scenario of f.scenarios ?? GRID_SCENARIOS) {
    out.push({ players, difficulty, scenario });
  }
  return out;
}

const toRow = (c: Cell, wins: number, rotations: number, games: number): GridRow => {
  const r = { ...c, winRate: wins / games, avgRotations: rotations / games };
  return { ...r, pass: gatePass(r) };
};

// Single-threaded grid (used by the tests and for small runs).
export function runGrid(content: Content, games: number, seed: number): GridRow[] {
  return cells().map((c, i) => {
    const r = runCell(content, c.players, c.difficulty, c.scenario, games, cellSeed(seed, i));
    return toRow(c, r.winRate * games, r.avgRotations * games, games);
  });
}

// The same grid spread over worker threads; the totals do not depend on the worker count
// because every game is seeded by its own index.
export async function runGridParallel(
  contentDir: string, games: number, seed: number, workers: number, onProgress?: (done: number, total: number) => void,
): Promise<GridRow[]> {
  const all = cells();
  const jobs: Job[] = [];
  // Heaviest cells first so the tail is short.
  const order = all.map((c, i) => ({ c, i })).sort((a, b) => b.c.players - a.c.players);
  for (const { c, i } of order) {
    for (let start = 0; start < games; start += CHUNK) {
      jobs.push({ id: i, ...c, seed: cellSeed(seed, i) + start, count: Math.min(CHUNK, games - start) });
    }
  }
  const wins = new Array<number>(all.length).fill(0);
  const rots = new Array<number>(all.length).fill(0);
  const n = Math.max(1, Math.min(workers, MAX_WORKERS, jobs.length));
  const pool = Array.from({ length: n }, () => new Worker(new URL('./gridWorker.ts', import.meta.url), { workerData: { contentDir } }));
  let next = 0;
  let done = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const feed = (w: Worker): void => {
        const j = jobs[next++];
        if (j) w.postMessage(j);
      };
      for (const w of pool) {
        w.on('error', reject);
        w.on('message', (m: JobResult) => {
          wins[m.id]! += m.wins;
          rots[m.id]! += m.rotations;
          done++;
          onProgress?.(done, jobs.length);
          if (done === jobs.length) resolve(); else feed(w);
        });
        feed(w);
      }
    });
  } finally {
    await Promise.all(pool.map((w) => w.terminate()));
  }
  return all.map((c, i) => toRow(c, wins[i]!, rots[i]!, games));
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

function strengthLines(st: { players: number; gm: number; games: number }): string[] {
  const ok = st.players >= STRENGTH_MIN && st.gm >= STRENGTH_MIN;
  return [
    '',
    `Bot strength (5 players, intermediate, starter decks, ${st.games} games each): heuristic players beat a random GM ${pct(st.players)}; heuristic GM beats random players ${pct(st.gm)}.${ok ? '' : ' Both must be at least 70%: the results below are not trustworthy.'}`,
  ];
}

export function renderReport(rows: GridRow[], meta: ReportMeta): string {
  const gated = rows.filter((r) => r.scenario !== 'mixed');
  const passing = gated.filter((r) => r.pass).length;
  const lines = [
    '# Blackout balance report',
    '',
    ...(meta.label ? [`**${meta.label}**`, ''] : []),
    `- Date: ${meta.date}`,
    `- Games per cell: ${meta.games}`,
    `- Seed: ${meta.seed}`,
    `- Content commit: ${meta.commit}`,
    ...(meta.head ? [`- HEAD: ${meta.head}`] : []),
    `- Gated cells passing: ${passing}/${gated.length}`,
    ...(meta.strength ? strengthLines(meta.strength) : []),
    '',
    mvpGate ? 'Gate (MVP quick pass): player win rate 35-65% and average length 5-10 rotations.' : 'Gate (starter and full): player win rate 40-60% and average length 6-9 rotations. Mixed (starter players vs best GM deck) is reported only.',
    '',
    '| Players | Difficulty | Scenario | Win rate | Avg rotations | Gate |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.players} | ${r.difficulty} | ${r.scenario} | ${pct(r.winRate)} | ${r.avgRotations.toFixed(2)} | ${r.scenario === 'mixed' ? 'n/a' : r.pass ? 'pass' : 'FAIL'} |`),
    '',
  ];
  const warns = rows.filter((r) => r.scenario === 'mixed' && r.winRate < MIXED_WARN_BELOW);
  for (const r of warns) {
    lines.push(`Warning: mixed ${r.players} players ${r.difficulty}: player win rate ${pct(r.winRate)} is under ${pct(MIXED_WARN_BELOW)}.`);
  }
  if (warns.length > 0) lines.push('');
  return lines.join('\n');
}

function git(args: string[]): string {
  try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); } catch { return ''; }
}

const headCommit = (): string => git(['rev-parse', '--short', 'HEAD']) || 'unknown';

function contentCommit(): string {
  const c = git(['log', '-1', '--format=%h', '--', 'content']) || 'unknown';
  const dirty = git(['status', '--porcelain', '--', 'content', 'src', 'sim']) !== '';
  return dirty ? `${c} (plus uncommitted changes)` : c;
}

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function main(): Promise<void> {
  const games = Number(arg('games', String(DEFAULT_GAMES)));
  const seed = Number(arg('seed', '1'));
  const workers = Number(arg('workers', String(MAX_WORKERS)));
  if (!Number.isInteger(workers) || workers < 1) {
    console.error('error: --workers must be a positive integer');
    process.exit(2);
  }
  const list = (name: string): string[] | undefined => { const v = arg(name, ''); return v ? v.split(',') : undefined; };
  activeFilter = {
    players: list('players')?.map(Number), tiers: list('tiers') as Tier[] | undefined, scenarios: list('scenario') as Scenario[] | undefined,
  };
  mvpGate = process.argv.includes('--mvp-gate');
  const contentDir = arg('content', 'content');
  const out = arg('out', 'balance/report.md');
  if (!Number.isInteger(games) || games < 1 || !Number.isInteger(seed)) throw new Error('--games and --seed must be integers');
  loadContent(contentDir); // fail fast on invalid content
  const started = Date.now();
  const strengthGames = Number(arg('strength-games', '200'));
  const strength = strengthGames > 0 ? { ...botStrength(loadContent(contentDir), strengthGames, seed), games: strengthGames } : undefined;
  let lastLog = 0;
  const rows = await runGridParallel(contentDir, games, seed, workers, (d, t) => {
    if (Date.now() - lastLog > 30_000 || d === t) {
      lastLog = Date.now();
      console.error(`${d}/${t} jobs, ${Math.round((Date.now() - started) / 1000)}s`);
    }
  });
  const md = renderReport(rows, { date: new Date().toISOString().slice(0, 10), games, seed, commit: contentCommit(), head: headCommit(), strength, label: arg('label', '') || undefined });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, md);
  const gated = rows.filter((r) => r.scenario !== 'mixed');
  const failing = gated.filter((r) => !r.pass);
  for (const r of failing) {
    console.log(`FAIL ${r.players}p ${r.difficulty} ${r.scenario}: win ${pct(r.winRate)}, ${r.avgRotations.toFixed(2)} rot`);
  }
  console.log(`${gated.length - failing.length}/${gated.length} gated cells pass; ${Math.round((Date.now() - started) / 1000)}s; wrote ${out}`);
  process.exitCode = failing.length > 0 ? 1 : 0;
}

if (import.meta.main) await main();
