import { existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';

export type Req = IncomingMessage & { params?: Record<string, string>; url: string; path?: string; query?: URLSearchParams };
export type Res = ServerResponse;
export type Handler = (req: Req, res: Res) => Promise<void>;

export class HttpError extends Error {
  status: number;
  code: string;
  /** Optional machine-readable list sent next to the code (for example the engine's deck errors). Never built from user input. */
  details?: unknown[];
  constructor(status: number, code: string, details?: unknown[]) {
    super(code);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

export function sendJson(res: Res, status: number, body: unknown): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

interface Route { method: string; pattern: string; parts: string[]; h: Handler }

export class Router {
  private routes: Route[] = [];
  /** Runs before the single-page shell is served; true means it already answered (the silent sign-in redirect). */
  shellGate: ((req: Req, res: Res) => Promise<boolean>) | null = null;
  get(path: string, h: Handler): void { this.routes.push({ method: 'GET', pattern: path, parts: split(path), h }); }
  post(path: string, h: Handler): void { this.routes.push({ method: 'POST', pattern: path, parts: split(path), h }); }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let label = '-'; // route pattern only: raw paths can hold invite codes
    try {
      let u: URL;
      try {
        u = new URL(req.url ?? '/', 'http://localhost');
        decodeURIComponent(u.pathname); // a malformed percent-escape anywhere in the path is a bad request, not a 404 or a 500
      } catch { throw new HttpError(400, 'bad_request'); }
      const r = req as Req;
      r.path = u.pathname;
      r.query = u.searchParams;
      const parts = split(u.pathname);
      let pathMatched = false;
      for (const route of this.routes) {
        const params = match(route.parts, parts);
        if (!params) continue;
        pathMatched = true;
        if (route.method !== req.method) continue;
        r.params = params;
        label = `${route.method} ${route.pattern}`;
        await route.h(r, res);
        return;
      }
      if (!pathMatched && (req.method === 'GET' || req.method === 'HEAD')) {
        if (this.shellGate && isShellPath(u.pathname) && await this.shellGate(r, res)) return;
        if (serveClient(req, res, u.pathname)) return;
      }
      if (pathMatched) throw new HttpError(405, 'method_not_allowed');
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) {
        if (res.headersSent) { res.destroy(); return; }
        if (e.status === 413) { res.setHeader('connection', 'close'); res.once('finish', () => req.destroy()); }
        sendJson(res, e.status, e.details ? { error: e.code, details: e.details } : { error: e.code });
        return;
      }
      // error class and route pattern only: never a message (pg errors carry values), SQL, params or bodies
      console.error(`500 ${label} ${e instanceof Error ? e.constructor.name : typeof e}`);
      if (res.headersSent) res.destroy(); // a half-written response must not look complete
      else sendJson(res, 500, { error: 'internal' }); // never a stack trace
    }
  }
}

function split(p: string): string[] { return p.split('/').filter(Boolean); }

function match(pattern: string[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!;
    if (p.startsWith(':')) {
      try { params[p.slice(1)] = decodeURIComponent(parts[i]!); } catch { return null; }
    } else if (p !== parts[i]) return null;
  }
  return params;
}

/** The JSON object in a request body. 415 unless application/json; 413 (and the request is destroyed) over maxBytes; 400 on bad JSON. */
export async function readJson(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'bad_content_type');
  const chunks: Buffer[] = [];
  let n = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > maxBytes) {
        // stop reading now; the router destroys the request once the 413 has been written (destroying here would drop it)
        req.removeAllListeners('data');
        req.pause();
        reject(new HttpError(413, 'too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', resolve);
    req.on('error', () => reject(new HttpError(400, 'bad_request')));
  });
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new HttpError(400, 'bad_json');
}

// ---- the web client (dist/public) ----
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webm': 'video/webm', '.mp4': 'video/mp4',
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
/** The app's own pages: the single-page shell answers all of them. */
const SPA = /^\/(play\/[^/]+|join\/[^/]+|collection|decks|packs|tutorial|help)?$/;
/** A path the single-page shell answers (every page of the app). */
export const isShellPath = (path: string): boolean => SPA.test(path);
const HASHED = /\.[0-9a-f]{8}\.[a-z0-9]+$/; // [a-z0-9]: ".mp4" has a digit
const cache = new Map<string, Buffer>();
/** Compressed copies of the content-hashed files, keyed by `file|encoding`. Text files only; built once, then served from memory. */
const zcache = new Map<string, Buffer>();
const COMPRESSIBLE = /^(text\/|application\/json|image\/svg)/;

/** Picks br, then gzip, from Accept-Encoding (q=0 means refused). */
export function pickEncoding(accept: string | undefined): 'br' | 'gzip' | null {
  const ok = (name: string): boolean => {
    const m = new RegExp(`(?:^|,)\\s*${name}\\s*(?:;\\s*q=([0-9.]+))?\\s*(?:,|$)`, 'i').exec(accept ?? '');
    return !!m && (m[1] === undefined || Number(m[1]) > 0);
  };
  return ok('br') ? 'br' : ok('gzip') ? 'gzip' : null;
}

function compressed(file: string, body: Buffer, enc: 'br' | 'gzip', keep: boolean): Buffer {
  const key = `${file}|${enc}`;
  let z = zcache.get(key);
  if (!z) {
    z = enc === 'br'
      ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length } })
      : gzipSync(body, { level: 9 });
    if (keep) zcache.set(key, z);
  }
  return z;
}

function clientDir(): string { return resolve(process.env.BLACKOUT_PUBLIC_DIR ?? 'dist/public'); }

/** Parses a single `bytes=` range against a file size. 'full': none, or several ranges (answered with the whole file); 'bad': malformed or unsatisfiable (416). */
function parseRange(header: string, size: number): { start: number; end: number } | 'full' | 'bad' {
  if (header.includes(',')) return 'full';
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'bad';
  if (m[1] === '') { // suffix: the last n bytes
    const n = Number(m[2]);
    return n === 0 || size === 0 ? 'bad' : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start >= size || start > end ? 'bad' : { start, end };
}

/** Serves the built client: the shell for `/`, `/collection`, `/decks`, `/packs`, `/tutorial`, `/help`, `/play/:id` and `/join/:code`, and files by name (content-hashed names are cached for a year). False: not ours. */
function serveClient(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  const dir = clientDir();
  let file: string;
  if (SPA.test(path)) file = join(dir, 'index.html');
  else {
    if (!/^\/[A-Za-z0-9._-]+$/.test(path) || path.includes('..')) return false;
    file = join(dir, path);
    if (!file.startsWith(dir + sep)) return false;
  }
  let body = cache.get(file);
  if (!body) {
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    body = readFileSync(file);
    if (HASHED.test(file)) cache.set(file, body);
  }
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  const hashed = HASHED.test(file);
  const headers: Record<string, string | number> = {
    'content-type': type, 'x-content-type-options': 'nosniff',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  // Hashed bundles are ~200 KB of text: send them brotli/gzip compressed (about 4x smaller). The shell is tiny; it goes as is.
  if (hashed && COMPRESSIBLE.test(type) && body.length > 1024) {
    headers['vary'] = 'Accept-Encoding';
    const enc = pickEncoding(req.headers['accept-encoding']);
    if (enc) { body = compressed(file, body, enc, true); headers['content-encoding'] = enc; }
  }
  let status = 200;
  if (type.startsWith('video/')) {
    // Safari will not play a <video> without 206, and seeking needs it elsewhere. Videos are never compressed, so body is the file.
    headers['accept-ranges'] = 'bytes';
    const rh = req.headers.range;
    const r = rh === undefined ? 'full' : parseRange(rh, body.length);
    if (r === 'bad') {
      headers['content-range'] = `bytes */${body.length}`; headers['content-length'] = 0;
      res.writeHead(416, headers);
      res.end();
      return true;
    }
    if (r !== 'full') {
      status = 206;
      headers['content-range'] = `bytes ${r.start}-${r.end}/${body.length}`;
      body = body.subarray(r.start, r.end + 1);
    }
  }
  headers['content-length'] = body.length;
  if (type.startsWith('text/html')) { headers['content-security-policy'] = CSP; headers['referrer-policy'] = 'no-referrer'; headers['x-frame-options'] = 'DENY'; }
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}
