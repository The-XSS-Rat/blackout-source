// P4: chat bodies and callsigns reach the page through text nodes only. This keeps every HTML sink out of the client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('the client never uses an HTML-parsing sink', () => {
  const dir = 'src/client';
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const code = readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    // outerHTML is read-only in main.ts (a re-render comparison), never assigned
    assert.ok(!/\.(innerHTML|insertAdjacentHTML)\b|document\.write\(|\.outerHTML\s*=(?!=)|DOMParser|createContextualFragment/.test(code), `${f} uses an HTML sink`);
  }
});

test('dom.ts appends only text nodes for strings', () => {
  const src = readFileSync('src/client/dom.ts', 'utf8');
  assert.ok(src.includes('document.createTextNode(String(k))'));
});
