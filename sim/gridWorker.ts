// Worker thread for the balance grid: runs a chunk of games for one cell and posts the totals.
import { parentPort, workerData } from 'node:worker_threads';
import { loadContent } from '../src/content/load.ts';
import { runGame } from './simulate.ts';
import type { Scenario } from './simulate.ts';
import type { Tier } from '../src/rules/types.ts';

export interface Job { id: number; players: number; difficulty: Tier; scenario: Scenario; seed: number; count: number }
export interface JobResult { id: number; wins: number; rotations: number }

const content = loadContent((workerData as { contentDir: string }).contentDir);
parentPort!.on('message', (j: Job) => {
  let wins = 0;
  let rotations = 0;
  for (let i = 0; i < j.count; i++) {
    const r = runGame(content, { players: j.players, difficulty: j.difficulty, scenario: j.scenario, seed: j.seed + i });
    if (r.winner === 'players') wins++;
    rotations += r.rotations;
  }
  parentPort!.postMessage({ id: j.id, wins, rotations } satisfies JobResult);
});
