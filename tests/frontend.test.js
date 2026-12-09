const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('package.json targets Node 22.x and has no cheerio dependency', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines.node, '22.x');
  assert.equal(pkg.dependencies?.cheerio, undefined);
});

test('vercel.json and manifest.webmanifest are valid JSON with required headers', () => {
  const vercel = JSON.parse(read('vercel.json'));
  assert.equal(vercel.functions['api/*.js'].maxDuration, 30);
  const swRule = vercel.headers.find((h) => h.source === '/sw.js');
  assert.ok(swRule, 'Missing /sw.js header rule');
  assert.ok(swRule.headers.some((h) => h.key === 'Cache-Control' && /no-cache/.test(h.value)));

  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.start_url, '/');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
});

test('.vercelignore excludes React Native, tests, and CI files', () => {
  const lines = read('.vercelignore').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const expected of ['App.tsx', 'src', 'components', 'tests', '.github']) {
    assert.ok(lines.includes(expected), `.vercelignore missing "${expected}"`);
  }
});

test('.github/workflows/build-ipa.yml uses macos-14, Node 22, and valid scheme resolution', () => {
  const yml = read('.github/workflows/build-ipa.yml');
  assert.match(yml, /runs-on:\s*macos-14/);
  assert.doesNotMatch(yml, /macos-13/);
  assert.match(yml, /node-version:\s*22/);
  assert.doesNotMatch(yml, /-scheme\s+\*/);
  assert.match(yml, /APP_PATH=/);
});

test('sw.js parses cleanly and has no Date.now() cache leak', () => {
  const sw = read('sw.js');
  assert.doesNotMatch(sw, /Date\.now\s*\(/, 'sw.js must not use Date.now() for CACHE_NAME');
  assert.doesNotThrow(() => new vm.Script(sw, { filename: 'sw.js' }));
});

test('index.html scripts compile cleanly, all DOM IDs & icon names are valid, and v2.1 features exist', () => {
  const html = read('index.html');

  // 1. Kiểm tra cú pháp toàn bộ thẻ <script> trong index.html
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length >= 2, 'Expected bootstrap and main script blocks');
  scripts.forEach((code, idx) => {
    assert.doesNotThrow(() => new vm.Script(code, { filename: `index.html#script-${idx}` }));
  });

  const mainScript = scripts[scripts.length - 1];

  // 2. Kiểm tra toàn bộ ID tĩnh được truy vấn bởi $('#...') tồn tại trong HTML
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const queriedIds = [...mainScript.matchAll(/\$\('#([a-zA-Z0-9_-]+)'\)/g)].map((m) => m[1]);
  // Loại trừ các ID được tạo động trong template string (st-retry, st-open)
  const dynamicIds = new Set(['st-retry', 'st-open']);
  for (const id of new Set(queriedIds)) {
    if (dynamicIds.has(id)) continue;
    assert.ok(htmlIds.has(id), `Script references missing element ID #${id}`);
  }

  // 3. Kiểm tra toàn bộ data-ic="..." tồn tại trong bảng IC
  const icBlockMatch = mainScript.match(/const IC = \{([\s\S]*?)\n\};/);
  assert.ok(icBlockMatch, 'Could not find IC icon map');
  const definedIcons = new Set(
    [...icBlockMatch[1].matchAll(/(?:'([^']+)'|([a-z0-9-]+))\s*:/gi)].map((m) => m[1] || m[2]),
  );
  const usedIcons = [...html.matchAll(/data-ic="([^"]+)"/g)].map((m) => m[1]);
  for (const name of new Set(usedIcons)) {
    assert.ok(definedIcons.has(name), `HTML uses undefined icon data-ic="${name}"`);
  }

  // 4. Kiểm tra các nâng cấp & bản vá v2.1 hiện diện đầy đủ
  assert.match(html, /html\[data-theme="dark"\]/, 'Missing Dark theme');
  assert.match(html, /html\[data-theme="sepia"\]/, 'Missing Sepia theme');
  assert.match(html, /--post-fs:/, 'Missing adjustable font size CSS var');
  assert.match(mainScript, /raiseOv\(/, 'Missing dynamic overlay z-index fix');
  assert.match(mainScript, /isPostOrGotoUrl/, 'Missing /posts redirect handler');
  assert.match(mainScript, /Promise\.allSettled\(\s*archiveDomains\.map/, 'Missing parallel Wayback recovery');
  assert.match(mainScript, /stopSearch/, 'Missing search cancellation');
  assert.match(mainScript, /seq !== fReqSeq/, 'Missing forum box race condition guard');
  assert.match(mainScript, /setupCollapsibleBlockquotes/, 'Missing collapsible blockquote feature');
  assert.match(mainScript, /r-author-sel/, 'Missing author filter');
  assert.match(mainScript, /#g-stop/, 'Missing gallery stop scan button');
  assert.match(mainScript, /addEventListener\('wheel'/, 'Missing mouse wheel zoom');
  assert.match(mainScript, /buildBackupPayload/, 'Missing JSON backup export');
  assert.match(mainScript, /importBackupPayload/, 'Missing JSON backup import');
});
