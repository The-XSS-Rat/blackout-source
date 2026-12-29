import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Content } from '../rules/types.ts';
import { validateContent } from './schema.ts';
import type { RawContent } from './schema.ts';

function read(dir: string, file: string): unknown {
  return parse(readFileSync(join(dir, file), 'utf8'));
}

function list(v: unknown, file: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${file}: expected a YAML list`);
  return v;
}

// Reads the six YAML files without validating them.
export function readRawContent(dir: string): RawContent {
  const boardsFile = (read(dir, 'boards.yaml') ?? {}) as { templates?: unknown; assetNames?: unknown };
  return {
    cards: [
      ...list(read(dir, 'cards/player.yaml'), 'cards/player.yaml'),
      ...list(read(dir, 'cards/gm.yaml'), 'cards/gm.yaml'),
    ],
    heroes: list(read(dir, 'heroes.yaml'), 'heroes.yaml'),
    recipes: list(read(dir, 'recipes.yaml'), 'recipes.yaml'),
    boards: list(boardsFile.templates, 'boards.yaml templates'),
    assetNames: boardsFile.assetNames,
    balance: read(dir, 'balance.yaml'),
    starters: read(dir, 'starters.yaml'),
  };
}

// Loads and validates content; throws listing every validation error.
export function loadContent(dir: string): Content {
  const res = validateContent(readRawContent(dir));
  if (!res.ok) throw new Error(`Invalid content in ${dir}:\n${res.errors.join('\n')}`);
  return res.content;
}
