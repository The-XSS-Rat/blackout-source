// WebSocket hub (A §4.5, §3.5), one replica: server to client only. notify(gameId) is the single entry point
// (LISTEN/NOTIFY can replace its body later). Everything sent is viewFor / eventsForViewer of the socket's own viewer.
import { createHash } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Pool } from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import type { Config } from './config.ts';
import { HttpError } from './http.ts';
import type { Req } from './http.ts';
import { requireRole, requireSession, SIGN_IN } from './auth/session.ts';
import { loadFullState, tableNames, viewerOf } from './views.ts';
import type { TableNames } from './views.ts';
import { eventsForViewer, viewFor } from '../rules/views.ts';
import type { GameView, Viewer } from '../rules/views.ts';
import type { GameState } from '../rules/state.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEARTBEAT_MS = 30_000;
export const MAX_SOCKETS_PER_ACCOUNT = 10;
export const MAX_SOCKETS = 2000;
const MAX_SUBS_PER_SOCKET = 20;
const RESUB_GAP_MS = 2000;

interface Sub { viewer: Viewer; cursor: number; hash: string; ended: boolean; at: number }
interface Conn {
  ws: WebSocket; uid: string; exp: number; epoch: number; subs: Map<string, Sub>; pending: Set<string>;
  alive: boolean; window: number; count: number;
}
type WireView = Omit<GameView, 'events'>;

/** The view as pushed: no events (they travel in their own frames). */
function wireView(state: GameState, viewer: Viewer): WireView {
  const { events: _events, ...rest } = viewFor(state, viewer);
  return rest;
}

const hubs = new Set<Hub>();

/** The single entry point after a game commit. Fire and forget; never throws. */
export function notify(gameId: string): void {
  for (const h of hubs) void h.push(gameId);
}

/** A public chat line to every socket subscribed to the game (GM sockets included: public chat by design). */
export function pushChat(gameId: string, m: { callsign: string; body: string; at: string }): void {
  for (const h of hubs) h.chat(gameId, m);
}

const send = (ws: WebSocket, msg: object) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

class Hub {
  private conns = new Set<Conn>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 512 });
  private chains = new Map<string, Promise<void>>();
  private pushing = new Map<string, { queued: boolean; done: Promise<void> }>();
  private timer: NodeJS.Timeout;
  private pool: Pool;
  private cfg: Config;

  constructor(pool: Pool, cfg: Config) {
    this.pool = pool;
    this.cfg = cfg;
    this.timer = setInterval(() => { void this.heartbeat(); }, HEARTBEAT_MS);
    this.timer.unref();
  }

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: number, text: string) => { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); socket.destroy(); };
    try {
      if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/ws') return refuse(404, 'Not Found');
      if (req.headers.origin !== this.cfg.publicOrigin) return refuse(403, 'Forbidden');
      const s = await requireSession(req as Req, this.cfg, this.pool);
      requireRole(s, SIGN_IN);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.add(ws, s.uid, s.exp, s.epoch));
    } catch (e) {
      if (e instanceof HttpError) refuse(e.status === 401 ? 401 : 403, e.status === 401 ? 'Unauthorized' : 'Forbidden');
      else refuse(500, 'Internal Server Error');
    }
  }

  private add(ws: WebSocket, uid: string, exp: number, epoch: number): void {
    let mine = 0;
    for (const x of this.conns) if (x.uid === uid) mine++;
    if (mine >= MAX_SOCKETS_PER_ACCOUNT || this.conns.size >= MAX_SOCKETS) { ws.close(4429, 'too_many_sockets'); return; }
    const c: Conn = { ws, uid, exp, epoch, subs: new Map(), pending: new Set(), alive: true, window: 0, count: 0 };
    this.conns.add(c);
    ws.on('pong', () => { c.alive = true; });
    ws.on('close', () => { this.conns.delete(c); });
    ws.on('error', () => { ws.terminate(); });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const now = Math.floor(Date.now() / 1000);
      if (c.window !== now) { c.window = now; c.count = 0; }
      if (++c.count > 20) return; // more than 20 a second: ignored
      let m: unknown;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (typeof m !== 'object' || m === null) return;
      const { t, gameId, cursor } = m as { t?: unknown; gameId?: unknown; cursor?: unknown };
      if (t === 'unsub' && typeof gameId === 'string') c.subs.delete(gameId);
      if (t !== 'sub') return;
      const badSub = () => send(ws, { t: 'error', code: 'bad_sub' });
      if (typeof gameId !== 'string' || !UUID.test(gameId)) return badSub();
      if (cursor !== undefined && (typeof cursor !== 'number' || !Number.isInteger(cursor))) return badSub();
      const want = Math.max(0, cursor ?? 0); // the upper bound (the list length) is applied once the list is known
      const had = c.subs.get(gameId);
      if (c.pending.has(gameId)) return; // a subscribe for this game is already in flight
      if (had) {
        // already subscribed: ignore, unless the client's cursor differs and 2 s have passed since the last time
        if (want === had.cursor || Date.now() - had.at < RESUB_GAP_MS) return;
      } else if (c.subs.size >= MAX_SUBS_PER_SOCKET) return badSub();
      c.pending.add(gameId);
      void this.subscribe(c, gameId, want).catch(() => ws.close(1011)).finally(() => c.pending.delete(gameId));
    });
  }

  /** Per-game queue so the initial send and later pushes never interleave. */
  private run(gameId: string, fn: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(gameId) ?? Promise.resolve()).then(fn).catch(() => { /* never break the chain */ });
    this.chains.set(gameId, next);
    void next.then(() => { if (this.chains.get(gameId) === next) this.chains.delete(gameId); });
    return next;
  }

  private subscribe(c: Conn, gameId: string, want: number): Promise<void> {
    return this.run(gameId, async () => {
      const deny = () => c.ws.close(4403, 'forbidden'); // same answer for an unknown game and a game that is not yours
      const g = (await this.pool.query<{ gm_uid: string }>('SELECT gm_uid FROM games WHERE id = $1', [gameId])).rows[0];
      const viewer = g ? await viewerOf(this.pool, gameId, g.gm_uid, c.uid) : null;
      if (!viewer || viewer.kind === 'admin') return deny();
      const state = await loadFullState(this.pool, gameId);
      if (!state) return deny();
      const names = await tableNames(this.pool, gameId);
      const view = wireView(state, viewer);
      const events = eventsForViewer(state, viewer, 0);
      const ended = state.phase === 'ended';
      // after the end the lists differ from what a client saw before (the GM's gains the reveal): always resend from 0
      const from = ended ? 0 : Math.min(want, events.length);
      c.subs.set(gameId, { viewer, cursor: events.length, hash: hashOf({ view, names }), ended, at: Date.now() });
      send(c.ws, { t: 'view', gameId, view, ...names });
      const tail = events.slice(from);
      if (ended) send(c.ws, { t: 'events', gameId, from: 0, reset: true, events });
      else if (tail.length > 0) send(c.ws, { t: 'events', gameId, from, events: tail });
    });
  }

  /** Coalesced per game: at most one load in flight and one queued behind it; every push sees the latest committed state. */
  push(gameId: string): Promise<void> {
    if (![...this.conns].some((c) => c.subs.has(gameId) || c.pending.has(gameId))) return Promise.resolve();
    const cur = this.pushing.get(gameId);
    if (cur) { cur.queued = true; return cur.done; }
    const entry = { queued: false, done: Promise.resolve() };
    this.pushing.set(gameId, entry);
    entry.done = this.run(gameId, async () => {
      for (;;) {
        entry.queued = false;
        try { await this.pushOnce(gameId); } catch { /* the next push retries */ }
        if (!entry.queued) { this.pushing.delete(gameId); return; } // checked and removed in one synchronous step: no push is lost
      }
    });
    return entry.done;
  }

  private async pushOnce(gameId: string): Promise<void> {
    if (![...this.conns].some((c) => c.subs.has(gameId) || c.pending.has(gameId))) return;
    const state = await loadFullState(this.pool, gameId);
    if (!state) return;
    const names: TableNames = await tableNames(this.pool, gameId);
    const ended = state.phase === 'ended';
    for (const c of this.conns) {
      const sub = c.subs.get(gameId);
      if (!sub) continue;
      if (Date.now() > c.exp) { c.ws.close(4001, 'expired'); continue; }
      const view = wireView(state, sub.viewer);
      const events = eventsForViewer(state, sub.viewer, 0);
      if (ended && !sub.ended) {
        // the end reveal rewrites the viewer's event list: reset the cursor and resend everything
        sub.ended = true;
        sub.hash = hashOf({ view, names });
        sub.cursor = events.length;
        send(c.ws, { t: 'view', gameId, view, ...names });
        send(c.ws, { t: 'events', gameId, from: 0, reset: true, events });
        continue;
      }
      const hash = hashOf({ view, names });
      const fresh = events.slice(sub.cursor);
      if (hash === sub.hash && fresh.length === 0) continue; // nothing this viewer can see changed: no push
      if (hash !== sub.hash) send(c.ws, { t: 'view', gameId, view, ...names });
      if (fresh.length > 0) send(c.ws, { t: 'events', gameId, from: sub.cursor, events: fresh });
      sub.cursor = events.length;
      sub.hash = hash;
    }
  }

  chat(gameId: string, m: { callsign: string; body: string; at: string }): void {
    for (const c of this.conns) if (c.subs.has(gameId)) send(c.ws, { t: 'chat', gameId, ...m });
  }

  private async heartbeat(): Promise<void> {
    for (const c of this.conns) {
      if (!c.alive) { c.ws.terminate(); continue; }
      let ok = Date.now() <= c.exp;
      if (ok) {
        try {
          const r = await this.pool.query<{ session_epoch: number }>('SELECT session_epoch FROM accounts WHERE uid = $1', [c.uid]);
          ok = r.rows[0]?.session_epoch === c.epoch;
        } catch { /* database trouble: keep the socket, check again next beat */ }
      }
      if (!ok) { c.ws.close(4001, 'expired'); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }

  close(): void {
    clearInterval(this.timer);
    for (const c of this.conns) c.ws.close(1012, 'restart');
    this.conns.clear();
    hubs.delete(this);
  }
}

/** Wires `GET /ws` upgrades on the server to a hub; closing the server closes the hub. */
export function attachHub(server: Server, pool: Pool, cfg: Config): void {
  const hub = new Hub(pool, cfg);
  hubs.add(hub);
  server.on('upgrade', (req, socket, head) => { void hub.upgrade(req, socket, head); });
  // upgraded sockets are not tracked by the http server, so server.close() would wait on them forever: close the hub first
  const close = server.close.bind(server);
  server.close = (cb?: (err?: Error) => void) => { hub.close(); return close(cb); };
}
