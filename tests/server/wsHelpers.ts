// WebSocket test client: records every message and lets a test wait for the next one.
import { WebSocket } from 'ws';
import type { User } from './gameHarness.ts';

export interface Client { ws: WebSocket; msgs: any[]; raw: string[]; closed: Promise<number>; waitFor(pred: (m: any) => boolean, ms?: number): Promise<any>; sub(gameId: string, cursor?: number): void; close(): void }

export function connect(base: string, u: User, origin: string | null = 'https://blackout.example'): Promise<Client> {
  const headers: Record<string, string> = {};
  if (u.cookie) headers.cookie = u.cookie;
  if (origin) headers.origin = origin;
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers });
  const msgs: any[] = [], raw: string[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (d) => { const t = d.toString(); raw.push(t); msgs.push(JSON.parse(t)); });
  const c: Client = {
    ws, msgs, raw, closed,
    waitFor: (pred, ms = 3000) => new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        const m = msgs.find(pred);
        if (m) return resolve(m);
        if (Date.now() - start > ms) return reject(new Error('timeout waiting for message'));
        setTimeout(tick, 10);
      };
      tick();
    }),
    sub: (gameId, cursor = 0) => ws.send(JSON.stringify({ t: 'sub', gameId, cursor })),
    close: () => ws.close(),
  };
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve(c));
    ws.on('error', (e) => reject(e));
    ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
  });
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
