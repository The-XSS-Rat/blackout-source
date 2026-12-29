// Silent sign-in through the shared XSS Rat account.
// A signed-out page navigation goes once through Keycloak with
// prompt=none. Signed in there → signed in here, no click; otherwise straight back, signed out, no error.
// A marker cookie stops loops: "1" after a probe (a few minutes), "out" after Sign out here (12 hours). A click on
// "Sign in" clears it. Pure functions only, so the tests load this file directly.
import type { IncomingHttpHeaders } from 'node:http';
import type { Config } from '../config.ts';
import { cookieHeader, parseCookies } from './session.ts';

export const PROBE_TTL_S = 5 * 60;
export const OUT_TTL_S = 12 * 3600;

/** Keycloak's answers to prompt=none that only mean "not signed in there (or it needs a click)". */
export const SILENT_ERRORS: ReadonlySet<string> = new Set(['login_required', 'interaction_required', 'consent_required', 'account_selection_required']);
export const isSilentError = (code: string | null | undefined): boolean => SILENT_ERRORS.has(String(code ?? ''));

// Crawlers, link unfurlers and scripted clients: never bounced through Keycloak.
const BOT_UA = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|preview|whatsapp|telegram|discord|slack|curl|wget|python|httpclient|okhttp|go-http|java\/|libwww|headless|lighthouse|pingdom|uptime|monitor|node-fetch|undici/i;

/** `__Host-bo_sso` (Secure, Path=/, no Domain); `bo_sso` on the plain-http localhost dev setup only. */
export const markerName = (cfg: Pick<Config, 'devLogin'>): string => (cfg.devLogin ? 'bo_sso' : '__Host-bo_sso');

export function markerSetCookie(cfg: Pick<Config, 'devLogin'>, value: '1' | 'out'): string {
  return cookieHeader(markerName(cfg), value, value === 'out' ? OUT_TTL_S : PROBE_TTL_S, !cfg.devLogin);
}
export const markerClearCookie = (cfg: Pick<Config, 'devLogin'>): string => cookieHeader(markerName(cfg), '', 0, !cfg.devLogin);
export const readMarker = (cfg: Pick<Config, 'devLogin'>, cookie: string | undefined): string | null => parseCookies(cookie)[markerName(cfg)] || null;

/**
 * Only a real top-level page load by a browser: GET, asks for HTML, a navigation to a document (when the browser says
 * so), not a prefetch, not a crawler or script. Sign-in state and the marker are the caller's checks.
 */
export function isPageNavigation(method: string | undefined, h: IncomingHttpHeaders): boolean {
  if (method !== 'GET') return false;
  const g = (k: string): string => { const v = h[k]; return Array.isArray(v) ? v.join(',') : v ?? ''; };
  const mode = g('sec-fetch-mode'), dest = g('sec-fetch-dest');
  if (mode && mode !== 'navigate') return false;
  if (dest && dest !== 'document') return false;
  if (!/text\/html/i.test(g('accept'))) return false;
  if (/prefetch|prerender/i.test(`${g('sec-purpose')} ${g('purpose')} ${g('x-purpose')} ${g('x-moz')}`)) return false;
  const ua = g('user-agent');
  return !!ua && !BOT_UA.test(ua);
}
