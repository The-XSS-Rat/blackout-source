import { isInt, isObj, isStr } from './schema-util.ts';
import type { Obj } from './schema-util.ts';

const PLAYER_KEYWORDS = ['probe', 'chain', 'hop', 'reclaim', 'bypass'];
const GM_KEYWORDS = ['lockIn', 'freeze', 'redHerring', 'lasting'];
const MAX_KEYWORDS: Record<string, number> = { normal: 1, rare: 2, ultra: 2 };

// Keywords are only validated and stored here; the engine gives them behaviour later.
export function checkKeywords(raw: Obj, err: (m: string) => void): void {
  const kws = raw.keywords;
  if (!Array.isArray(kws)) return err('keywords must be a list');
  const allowed = raw.kind === 'fix' || raw.kind === 'combo' ? PLAYER_KEYWORDS : raw.kind === 'snag' ? GM_KEYWORDS : [];
  const max = Object.hasOwn(MAX_KEYWORDS, raw.rarity as string) ? MAX_KEYWORDS[raw.rarity as string] : undefined;
  if (max !== undefined && kws.length > max) err(`a ${String(raw.rarity)} card may carry at most ${max} keyword${max === 1 ? '' : 's'}`);
  const seen = new Set<string>();
  for (const kw of kws) {
    if (!isObj(kw) || !isStr(kw.k)) {
      err('each keyword must be an object with a k name');
      continue;
    }
    if (!allowed.includes(kw.k)) err(`keyword '${kw.k}' is not allowed on a ${String(raw.side)} ${String(raw.kind)}`);
    if (seen.has(kw.k)) err(`duplicate keyword '${kw.k}'`);
    seen.add(kw.k);
    if (kw.k === 'bypass' && raw.rarity !== 'ultra') err("keyword 'bypass' is only allowed on ultra cards");
    if (kw.k === 'chain' && (!isInt(kw.n) || (kw.n as number) < 1 || (kw.n as number) > 20)) {
      err("keyword 'chain' needs n, an integer 1-20");
    }
  }
}
