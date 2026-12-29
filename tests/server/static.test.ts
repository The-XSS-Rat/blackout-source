import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router } from '../../src/server/http.ts';

test('the client shell answers /, /play/:id and /join/:code; hashed assets are cached for a year; nothing else leaks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bo-static-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(dir, 'app.12345678.js'), 'console.log(1)');
  writeFileSync(join(dir, 'secret.txt'), 'no');
  process.env.BLACKOUT_PUBLIC_DIR = dir;
  const router = new Router();
  const server = createServer((req, res) => { void router.handle(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const p of ['/', '/play/abc', '/join/xyz']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type') ?? '', /text\/html/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    }
    const js = await fetch(`${base}/app.12345678.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('cache-control') ?? '', /immutable/);
    assert.equal((await fetch(`${base}/app.js`)).status, 404);
    assert.equal((await fetch(`${base}/%2e%2e/etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/api/nothing`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);
  } finally {
    server.closeAllConnections(); server.close();
    delete process.env.BLACKOUT_PUBLIC_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
