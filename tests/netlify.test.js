const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');

const ROOT = path.resolve(__dirname, '..');
const { wrapVercelHandler } = require('../netlify/lib/adapter');

test('netlify.toml configures build, publish, Node 22, and all 4 /api/* redirects', () => {
  const toml = fs.readFileSync(path.join(ROOT, 'netlify.toml'), 'utf8');
  assert.match(toml, /command\s*=\s*"node scripts\/build-netlify\.js"/);
  assert.match(toml, /publish\s*=\s*"_site"/);
  assert.match(toml, /functions\s*=\s*"netlify\/functions"/);
  assert.match(toml, /NODE_VERSION\s*=\s*"22"/);
  assert.match(toml, /external_node_modules\s*=\s*\[\s*"impit"\s*\]/);
  for (const ep of ['proxy', 'img', 'forum', 'resolve-domain']) {
    assert.match(toml, new RegExp(`from\\s*=\\s*"/api/${ep}"`));
    assert.match(toml, new RegExp(`to\\s*=\\s*"/\\.netlify/functions/${ep}"`));
  }
});

test('scripts/build-netlify.js packages only static PWA assets into _site/', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/build-netlify.js')], { stdio: 'pipe' });
  const siteDir = path.join(ROOT, '_site');
  for (const rel of [
    'index.html',
    'styles.css',
    'sw.js',
    'manifest.webmanifest',
    'domain.json',
    'icon-180.png',
    'icon-192.png',
    'icon-512.png',
    'js/zip.js',
    'js/ui-enhance.js',
    'js/hls-loader.js',
  ]) {
    assert.ok(fs.existsSync(path.join(siteDir, rel)), `_site/ missing ${rel}`);
  }
  for (const excluded of ['App.tsx', 'api', 'ios-app', 'tests', 'netlify']) {
    assert.ok(!fs.existsSync(path.join(siteDir, excluded)), `_site/ must not contain ${excluded}`);
  }
  fs.rmSync(siteDir, { recursive: true, force: true });
});

test('netlify/lib/adapter.js adapts JSON, base64 request bodies, case-insensitive headers, and streamed binary responses', async () => {
  // 1. JSON + base64 request body + case-insensitive header
  const jsonFn = wrapVercelHandler(async (req, res) => {
    const parsed = JSON.parse(req.body);
    res.setHeader('X-Custom', 'ok');
    res.status(201).json({ method: req.method, key: req.headers['x-key'], q: req.query.foo, val: parsed.n });
  });
  const r1 = await jsonFn({
    httpMethod: 'POST',
    headers: { 'X-Key': 'secret123' },
    queryStringParameters: { foo: 'bar' },
    body: Buffer.from(JSON.stringify({ n: 42 })).toString('base64'),
    isBase64Encoded: true,
  });
  assert.equal(r1.statusCode, 201);
  assert.equal(r1.isBase64Encoded, false);
  assert.equal(r1.headers['x-custom'], 'ok');
  assert.deepEqual(JSON.parse(r1.body), { method: 'POST', key: 'secret123', q: 'bar', val: 42 });

  // 2. Streamed binary image response (like api/img.js)
  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
  const binFn = wrapVercelHandler(async (_req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    await new Promise((resolve) => {
      res.on('finish', resolve);
      Readable.from([samplePng.subarray(0, 6), samplePng.subarray(6)]).pipe(res);
    });
  });
  const r2 = await binFn({ httpMethod: 'GET', headers: {}, queryStringParameters: {} });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.isBase64Encoded, true);
  assert.equal(r2.headers['content-type'], 'image/png');
  assert.deepEqual(Buffer.from(r2.body, 'base64'), samplePng);
});

test('all 4 Netlify Function wrappers load cleanly and enforce API validation', async () => {
  const proxyFn = require('../netlify/functions/proxy').handler;
  const imgFn = require('../netlify/functions/img').handler;
  const forumFn = require('../netlify/functions/forum').handler;
  const resolveFn = require('../netlify/functions/resolve-domain').handler;

  const rProxy = await proxyFn({ httpMethod: 'GET', headers: {}, queryStringParameters: {} });
  assert.equal(rProxy.statusCode, 405);
  assert.match(rProxy.body, /POST/);

  const rImg = await imgFn({ httpMethod: 'DELETE', headers: {}, queryStringParameters: {} });
  assert.equal(rImg.statusCode, 405);

  const rForum = await forumFn({ httpMethod: 'POST', headers: {}, queryStringParameters: {} });
  assert.equal(rForum.statusCode, 405);

  const rResolve = await resolveFn({ httpMethod: 'POST', headers: {}, queryStringParameters: {} });
  assert.equal(rResolve.statusCode, 405);
});
