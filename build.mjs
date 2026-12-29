// Builds the server (dist/server.mjs) and, once src/client exists, the client (dist/public/).
import { build } from 'esbuild';
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/public', { recursive: true });

const migDir = 'src/server/migrations';
const migrations = readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()
  .map((name) => ({ name, sql: readFileSync(`${migDir}/${name}`, 'utf8') }));

const blocklist = readFileSync('content/blocklist.txt', 'utf8');
const blocklistInword = readFileSync('content/blocklist-inword.txt', 'utf8');

await build({
  entryPoints: ['src/server/main.ts'],
  outfile: 'dist/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  legalComments: 'none',
  sourcemap: false,
  banner: {
    js: `import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url); process.env.BLACKOUT_BUNDLED = '1'; globalThis.__BLACKOUT_MIGRATIONS__ = ${JSON.stringify(migrations)}; globalThis.__BLACKOUT_BLOCKLIST__ = ${JSON.stringify(blocklist)}; globalThis.__BLACKOUT_BLOCKLIST_INWORD__ = ${JSON.stringify(blocklistInword)};`,
  },
});

const hasClient = existsSync('src/client/main.ts');
if (hasClient) {
  // The client: one script, one stylesheet, and the card/hero/balance data the engine view needs to print cards.
  // Files are named by content hash so the server can cache them for a year; index.html is the only no-cache file.
  const { loadContent } = await import('./src/content/load.ts');
  const c = loadContent('content');
  const contentJson = JSON.stringify({
    cards: [...c.cards.values()], heroes: [...c.heroes.values()], recipes: c.recipes, balance: c.balance,
    starters: c.starters,
  });
  const hashed = (name, ext, data) => {
    const h = createHash('sha256').update(data).digest('hex').slice(0, 8);
    const file = `${name}.${h}.${ext}`;
    writeFileSync(`dist/public/${file}`, data);
    return `/${file}`;
  };
  // Help-page media (src/client/static/help/, optional): copied as help-<name>.<hash8>.<ext>; the name -> URL map goes into the bundle.
  // The server never compresses these (they are not in COMPRESSIBLE). A missing folder or file just leaves the page with placeholders.
  const helpDir = 'src/client/static/help';
  const helpMedia = {};
  if (existsSync(helpDir)) {
    for (const f of readdirSync(helpDir).sort()) {
      const dot = f.lastIndexOf('.');
      if (dot <= 0 || f.startsWith('.')) continue;
      helpMedia[f] = hashed(`help-${f.slice(0, dot)}`, f.slice(dot + 1), readFileSync(`${helpDir}/${f}`));
    }
  }
  const out = await build({
    entryPoints: ['src/client/main.ts'], outfile: 'app.js', write: false,
    bundle: true, format: 'iife', target: 'es2022', minify: process.argv.includes('--min'), legalComments: 'none',
    define: { __HELP_MEDIA__: JSON.stringify(helpMedia) },
  });
  const js = hashed('app', 'js', out.outputFiles[0].contents);
  const css = hashed('app', 'css', readFileSync('src/client/static/app.css'));
  const json = hashed('content', 'json', contentJson);
  const html = readFileSync('src/client/static/index.html', 'utf8').replace('__JS__', js).replace('__CSS__', css).replace('__CONTENT__', json);
  writeFileSync('dist/public/index.html', html);
}
console.log('built dist/server.mjs' + (hasClient ? ' and dist/public/' : ' (no client yet)'));
