import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router } from '../../src/server/http.ts';

const VIDEO = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
const MEDIA: Record<string, string> = {
  'help-a.12345678.webp': 'image/webp', 'help-b.12345678.jpg': 'image/jpeg', 'help-c.12345678.jpeg': 'image/jpeg',
  'help-d.12345678.webm': 'video/webm', 'help-e.12345678.mp4': 'video/mp4',
};

async function withServer(fn: (base: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'bo-help-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>shell</title>');
  for (const name of Object.keys(MEDIA)) writeFileSync(join(dir, name), VIDEO);
  writeFileSync(join(dir, 'secret.txt'), 'no');
  process.env.BLACKOUT_PUBLIC_DIR = dir;
  const router = new Router();
  const server = createServer((req, res) => { void router.handle(req, res); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally {
    server.closeAllConnections(); server.close();
    delete process.env.BLACKOUT_PUBLIC_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

const range = (base: string, name: string, value: string): Promise<Response> => fetch(`${base}/${name}`, { headers: { range: value } });
const bytes = async (r: Response): Promise<number[]> => [...Buffer.from(await r.arrayBuffer())];

test('/help serves the HTML shell signed out, with media-src in the CSP and the rest as strict', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/help`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await r.text(), /shell/);
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /media-src 'self'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /style-src 'self'(;|$)/);
    assert.match(csp, /img-src 'self' data:/);
    assert.doesNotMatch(csp, /unsafe-/);
  });
});

test('new media types have the right content type, are served whole and are never compressed', async () => {
  await withServer(async (base) => {
    for (const [name, type] of Object.entries(MEDIA)) {
      const r = await fetch(`${base}/${name}`, { headers: { 'accept-encoding': 'br, gzip' } });
      assert.equal(r.status, 200, name);
      assert.equal(r.headers.get('content-type'), type, name);
      assert.equal(r.headers.get('content-encoding'), null, name);
      assert.equal(r.headers.get('content-length'), '100', name);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.match(r.headers.get('cache-control') ?? '', /immutable/, name);
      assert.deepEqual(await bytes(r), [...VIDEO], name);
      const h = await fetch(`${base}/${name}`, { method: 'HEAD' });
      assert.equal(h.status, 200);
      assert.equal(h.headers.get('content-length'), '100');
      assert.equal((await h.arrayBuffer()).byteLength, 0);
    }
    for (const name of ['help-d.12345678.webm', 'help-e.12345678.mp4']) {
      assert.equal((await fetch(`${base}/${name}`)).headers.get('accept-ranges'), 'bytes', name);
    }
  });
});

test('Range on video: start-end, open-ended and suffix ranges give 206 with exact bytes', async () => {
  await withServer(async (base) => {
    for (const name of ['help-d.12345678.webm', 'help-e.12345678.mp4']) {
      let r = await range(base, name, 'bytes=10-19');
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 10-19/100');
      assert.equal(r.headers.get('content-length'), '10');
      assert.equal(r.headers.get('accept-ranges'), 'bytes');
      assert.match(r.headers.get('cache-control') ?? '', /immutable/);
      assert.deepEqual(await bytes(r), [...VIDEO.subarray(10, 20)]);

      r = await range(base, name, 'bytes=90-');
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 90-99/100');
      assert.equal(r.headers.get('content-length'), '10');
      assert.deepEqual(await bytes(r), [...VIDEO.subarray(90)]);

      r = await range(base, name, 'bytes=-5');
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 95-99/100');
      assert.deepEqual(await bytes(r), [...VIDEO.subarray(95)]);

      r = await range(base, name, 'bytes=-500'); // a suffix longer than the file is the whole file
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 0-99/100');

      r = await range(base, name, 'bytes=0-0');
      assert.equal(r.status, 206);
      assert.deepEqual(await bytes(r), [0]);

      r = await range(base, name, 'bytes=50-5000'); // end past the file is clamped
      assert.equal(r.status, 206);
      assert.equal(r.headers.get('content-range'), 'bytes 50-99/100');
    }
    const h = await fetch(`${base}/help-e.12345678.mp4`, { method: 'HEAD', headers: { range: 'bytes=0-9' } });
    assert.equal(h.status, 206);
    assert.equal(h.headers.get('content-length'), '10');
    assert.equal((await h.arrayBuffer()).byteLength, 0);
  });
});

test('Range on video: unsatisfiable or malformed ranges give 416; several ranges fall back to the whole file', async () => {
  await withServer(async (base) => {
    for (const bad of ['bytes=100-', 'bytes=200-300', 'bytes=-0', 'bytes=20-10', 'bytes=-', 'bytes=abc', 'items=0-5', 'bytes=0-5x']) {
      const r = await range(base, 'help-e.12345678.mp4', bad);
      assert.equal(r.status, 416, bad);
      assert.equal(r.headers.get('content-range'), 'bytes */100', bad);
      await r.arrayBuffer();
    }
    const multi = await range(base, 'help-e.12345678.mp4', 'bytes=0-4,10-14');
    assert.equal(multi.status, 200);
    assert.equal(multi.headers.get('content-range'), null);
    assert.equal(multi.headers.get('content-length'), '100');
    assert.deepEqual(await bytes(multi), [...VIDEO]);
  });
});

test('Range is ignored for images; path traversal and unknown names are still refused', async () => {
  await withServer(async (base) => {
    const r = await range(base, 'help-a.12345678.webp', 'bytes=0-9');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-range'), null);
    assert.equal(r.headers.get('content-length'), '100');
    await r.arrayBuffer();
    for (const p of ['/%2e%2e/etc/passwd', '/..%2fsecret.txt', '/help/help-a.12345678.webp', '/sub/x.mp4', '/missing.12345678.mp4']) {
      assert.equal((await fetch(base + p)).status, 404, p);
    }
  });
});
