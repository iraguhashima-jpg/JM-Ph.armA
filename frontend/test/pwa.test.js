import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const publicUrl = (path) => new URL(`../public/${path}`, import.meta.url);

test('install manifest describes JM PHARMA and includes standard desktop icons', async () => {
  const manifest = JSON.parse(await readFile(publicUrl('manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'JM PHARMA');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '192x192' && icon.type === 'image/png'));
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable'));
});

test('service worker caches only the app shell and bundled assets, never API data', async () => {
  const worker = await readFile(publicUrl('sw.js'), 'utf8');
  assert.match(worker, /url\.pathname === '\/api' \|\| url\.pathname\.startsWith\('\/api\/'\)/);
  assert.match(worker, /url\.pathname\.startsWith\('\/assets\/'\)/);
  assert.doesNotMatch(worker, /caches\.(?:match|put)\(request\)/);
  assert.match(worker, /fetch\(request\)\.catch/);
});

test('production registers the service worker and the document links the install metadata', async () => {
  const [main, document] = await Promise.all([
    readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../index.html', import.meta.url), 'utf8')
  ]);
  assert.match(main, /import\.meta\.env\.PROD/);
  assert.match(main, /navigator\.serviceWorker\.register\('\/sw\.js'\)/);
  assert.match(document, /rel="manifest" href="\/manifest\.webmanifest"/);
  assert.match(document, /apple-mobile-web-app-capable/);
});
