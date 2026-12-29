// Small shared helpers for the content validators.
export type Obj = Record<string, unknown>;

export const DOMAINS = ['web', 'routing', 'addressing', 'wireless', 'cloud', 'cabling'];
// A networking standard: RFC, IEEE, ITU-T/ITU-R, TIA, ISO, IEC, MEF, W3C or 3GPP.
export const REF_RE = /^(RFC \d+|IEEE 802\.\d+[A-Za-z]*|ITU-[TR] [A-Z]\.\d+(\.\d+)?|TIA-\d+|ISO \d+|ISO\/IEC \d+(-\d+)*|IEC \d+(-\d+)*|MEF \d+|W3C [A-Z][A-Za-z ]+|3GPP TS \d+\.\d+)$/;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isInt = (v: unknown): v is number => Number.isInteger(v);
export const isStr = (v: unknown): v is string => typeof v === 'string';
export const nonEmpty = (v: unknown): v is string => isStr(v) && v.trim().length > 0;

export const ZONES = ['edge', 'access', 'distribution', 'core'];
export const ZONE_OUTSIDE: Record<string, string> = { access: 'edge', distribution: 'access', core: 'distribution' };

export function idOf(v: unknown, fallback: string): string {
  return isObj(v) && nonEmpty(v.id) ? v.id : fallback;
}
