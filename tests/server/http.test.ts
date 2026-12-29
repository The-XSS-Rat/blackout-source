import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router, readJson, sendJson } from '../../src/server/http.ts';

async function serve(setup: (r: Router) => void) {
  const router = new Router();
  setup(router);
  const server = createServer((q, s) => { void router.handle(q, s); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

test('a throwing route answers exactly {"error":"internal"} and logs class and route only', async () => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  const s = await serve((r) => r.get('/boom/:code', async () => { throw Object.assign(new Error('duplicate key value violates (secret-value)'), { detail: 'Key (x)=(secret-value)' }); }));
  try {
    const r = await fetch(`${s.base}/boom/INVITE-CODE`);
    assert.equal(r.status, 500);
    assert.equal(await r.text(), '{"error":"internal"}');
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /GET \/boom\/:code/);
    assert.ok(!lines[0]!.includes('secret-value') && !lines[0]!.includes('INVITE-CODE'));
  } finally { console.error = orig; await s.close(); }
});

test('a handler that throws after headers were sent destroys the response', async () => {
  const orig = console.error;
  console.error = () => {};
  const s = await serve((r) => r.get('/half', async (_q, res) => { res.writeHead(200, { 'content-length': '100' }); res.write('part'); await new Promise((x) => setTimeout(x, 20)); throw new Error('late'); }));
  try {
    await assert.rejects(async () => { const r = await fetch(`${s.base}/half`); await r.text(); });
  } finally { console.error = orig; await s.close(); }
});

test('readJson: 415 without JSON content type, 400 on bad JSON or non-object, 413 over the cap', async () => {
  const s = await serve((r) => r.post('/j', async (q, res) => sendJson(res, 200, await readJson(q, 64))));
  try {
    const post = (body: string, ct = 'application/json') => fetch(`${s.base}/j`, { method: 'POST', headers: { 'content-type': ct }, body });
    assert.deepEqual(await (await post('{"a":1}')).json(), { a: 1 });
    assert.equal((await post('{"a":1}', 'application/json; charset=utf-8')).status, 200);
    assert.equal((await post('{"a":1}', 'text/plain')).status, 415);
    let r = await post('{nope');
    assert.deepEqual([r.status, await r.json()], [400, { error: 'bad_json' }]);
    r = await post('[1]');
    assert.equal(r.status, 400);
    r = await post(JSON.stringify({ a: 'x'.repeat(500) }));
    assert.deepEqual([r.status, await r.json()], [413, { error: 'too_large' }]);
  } finally { await s.close(); }
});
