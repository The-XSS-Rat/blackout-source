// Whether Claude can play on this server (an admin saved an API key, or the server has one). Fetched once, then cached.
import { api } from './api.ts';

let ready: boolean | null = null;
let pending = false;

/** true / false once known; null while loading, and then `onLoad` runs. */
export function claudeReady(onLoad: () => void): boolean | null {
  if (ready === null && !pending) {
    pending = true;
    void api<{ available: boolean }>('GET', '/api/claude').then((r) => {
      ready = r.ok ? r.data.available : false;
      pending = false;
      onLoad();
    });
  }
  return ready;
}

export function setClaudeReady(v: boolean): void { ready = v; }
