import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { pickEncoding, Router } from '../../src/server/http.ts';

test('pickEncoding prefers br, falls back to gzip, honours q=0', () => {
  assert.equal(pickEncoding('gzip, deflate, br'), 'br');
  assert.equal(pickEncoding('gzip'), 'gzip');
  assert.equal(pickEncoding('br;q=0, gzip;q=0.5'), 'gzip');
  assert.equal(pickEncoding('addressing'), null);
  assert.equal(pickEncoding(undefined), null);
  assert.equal(pickEncoding('xbr, gzipx'), null);
});

function raw(url: string, ae?: string): Promise<{ headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(url, { headers: ae ? { 'accept-encoding': ae } : {} }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
}

test('hashed text bundles are served brotli or gzip compressed; small and unhashed files are not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bo-z-'));
  const js = 'console.log("blackout");\n'.repeat(400);
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>x</title>');
  writeFileSync(join(dir, 'app.12345678.js'), js);
  writeFileSync(join(dir, 'tiny.87654321.css'), 'a{}');
  process.env.BLACKOUT_PUBLIC_DIR = dir;
  const router = new Router();
  const server = createServer((req, res) => { void router.handle(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    let r = await raw(`${base}/app.12345678.js`, 'gzip, deflate, br');
    assert.equal(r.headers['content-encoding'], 'br');
    assert.equal(r.headers['vary'], 'Accept-Encoding');
    assert.equal(Number(r.headers['content-length']), r.body.length);
    assert.equal(brotliDecompressSync(r.body).toString(), js);
    assert.ok(r.body.length < js.length / 4);
    r = await raw(`${base}/app.12345678.js`, 'gzip');
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(r.body).toString(), js);
    r = await raw(`${base}/app.12345678.js`);
    assert.equal(r.headers['content-encoding'], undefined);
    assert.equal(r.body.toString(), js);
    r = await raw(`${base}/tiny.87654321.css`, 'br');
    assert.equal(r.headers['content-encoding'], undefined);
    r = await raw(`${base}/`, 'br');
    assert.equal(r.headers['content-encoding'], undefined);
  } finally {
    server.closeAllConnections(); server.close();
    delete process.env.BLACKOUT_PUBLIC_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
