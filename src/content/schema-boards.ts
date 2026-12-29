// Validation of board templates (slots) and the asset-name table.
import type { BoardAsset, BoardTemplate, Content } from '../rules/types.ts';
import { DOMAINS, idOf, isInt, isObj, nonEmpty, ZONE_OUTSIDE, ZONES } from './schema-util.ts';

export function checkBoard(raw: unknown, index: number, errors: string[]): BoardTemplate | null {
  const id = idOf(raw, `boards[${index}]`);
  const err = (m: string) => errors.push(`board ${id}: ${m}`);
  if (!isObj(raw)) {
    err('must be an object');
    return null;
  }
  const before = errors.length;
  if (!nonEmpty(raw.id)) err('id must be a non-empty string');
  if (!isInt(raw.minPlayers) || !isInt(raw.maxPlayers)) err('minPlayers and maxPlayers must be integers');
  else if (raw.minPlayers > raw.maxPlayers) err('minPlayers must not exceed maxPlayers');
  if (!Array.isArray(raw.assets) || !Array.isArray(raw.links)) {
    err('assets and links must be lists');
    return null;
  }
  const assets = new Map<string, BoardAsset>();
  raw.assets.forEach((a: unknown, i: number) => {
    const aid = idOf(a, `assets[${i}]`);
    const aerr = (m: string) => err(`asset ${aid}: ${m}`);
    if (!isObj(a)) return aerr('must be an object');
    if (!nonEmpty(a.id)) aerr('id must be a non-empty string');
    if (assets.has(aid)) aerr('duplicate asset id');
    if (!ZONES.includes(a.zone as string)) aerr(`zone must be one of ${ZONES.join(', ')}`);
    if (!isInt(a.baseHp) || (a.baseHp as number) <= 0) aerr('baseHp must be an integer > 0');
    assets.set(aid, a as unknown as BoardAsset);
  });
  const adjacent = new Map<string, Set<string>>();
  for (const k of assets.keys()) adjacent.set(k, new Set());
  raw.links.forEach((l: unknown, i: number) => {
    if (!Array.isArray(l) || l.length !== 2 || !l.every(nonEmpty)) {
      return err(`link ${i} must be a pair of asset ids`);
    }
    const [x, y] = l as [string, string];
    for (const e of [x, y]) if (!assets.has(e)) err(`link ${x}-${y} names unknown asset '${e}'`);
    if (assets.has(x) && assets.has(y)) {
      adjacent.get(x)!.add(y);
      adjacent.get(y)!.add(x);
    }
  });
  const nonEdge = [...assets.values()].filter((a) => a.zone !== 'edge');
  if (nonEdge.length < 2) err('needs at least two non-edge assets');
  for (const a of nonEdge) {
    const outside = Object.hasOwn(ZONE_OUTSIDE, a.zone) ? ZONE_OUTSIDE[a.zone] : undefined;
    if (!outside) continue;
    const ok = [...(adjacent.get(a.id) ?? [])].some((n) => assets.get(n)?.zone === outside);
    if (!ok) err(`asset ${a.id} (${a.zone}) is not linked to an asset in the ${outside} zone`);
  }
  for (const zone of ['access', 'distribution', 'core']) {
    if (![...assets.values()].some((a) => a.zone === zone)) err(`needs at least one asset in the ${zone} zone`);
  }
  return errors.length === before ? (raw as unknown as BoardTemplate) : null;
}

// assetNames: { <zone>: { <domain>: [name, ...] } } with at least two names for every zone and domain.
export function checkAssetNames(raw: unknown, errors: string[]): Content['assetNames'] | null {
  const before = errors.length;
  if (!isObj(raw)) {
    errors.push('assetNames must be an object of zone to domain to names');
    return null;
  }
  for (const zone of ZONES) {
    const z = Object.hasOwn(raw, zone) ? raw[zone] : undefined;
    if (!isObj(z)) {
      errors.push(`assetNames.${zone}: must be an object of domain to names`);
      continue;
    }
    for (const d of DOMAINS) {
      const names = Object.hasOwn(z, d) ? z[d] : undefined;
      if (!Array.isArray(names) || names.length < 2 || !names.every(nonEmpty)) {
        errors.push(`assetNames.${zone}.${d}: must be a list of at least 2 non-empty names`);
      } else if (new Set(names).size !== names.length) errors.push(`assetNames.${zone}.${d}: duplicate name`);
    }
  }
  return errors.length === before ? (raw as unknown as Content['assetNames']) : null;
}
