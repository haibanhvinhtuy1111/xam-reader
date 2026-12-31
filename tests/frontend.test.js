const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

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
  assert.ok(vercel.headers.some((h) => h.source === '/styles.css'), 'Missing /styles.css header rule in vercel.json');
  assert.ok(vercel.headers.some((h) => h.source === '/js/(.*)'), 'Missing /js/(.*) header rule in vercel.json');

  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.start_url, '/');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

  const domRule = vercel.headers.find((h) => h.source === '/domain.json');
  assert.ok(domRule, 'Missing /domain.json header rule in vercel.json');
  const domJson = JSON.parse(read('domain.json'));
  assert.match(domJson.domain, /^https:\/\//);
  assert.ok(Array.isArray(domJson.fallbacks) && domJson.fallbacks.length >= 5, 'domain.json must include fallback mirrors');
});

test('.vercelignore excludes React Native, iOS native app, tests, and CI files', () => {
  const lines = read('.vercelignore').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const expected of ['App.tsx', 'src', 'components', 'ios-app', 'tests', '.github']) {
    assert.ok(lines.includes(expected), `.vercelignore missing "${expected}"`);
  }
});

test('CI workflows and iOS native IPA wrapper (ios-app) are valid', () => {
  const ipa = read('.github/workflows/build-ipa.yml');
  assert.match(ipa, /runs-on:\s*macos-15/);
  assert.doesNotMatch(ipa, /macos-13/);
  assert.match(ipa, /xcodegen generate/);
  assert.match(ipa, /CODE_SIGNING_ALLOWED=NO/);
  assert.match(ipa, /APP_PATH=/);
  assert.match(ipa, /XamReader\.ipa/);

  // Verify native Swift iOS wrapper files and default Vercel URL
  const infoPlist = read('ios-app/Info.plist');
  assert.match(infoPlist, /https:\/\/xam-reader\.vercel\.app\//);
  assert.match(infoPlist, /NSPhotoLibraryAddUsageDescription/);
  const projectYml = read('ios-app/project.yml');
  assert.match(projectYml, /GENERATE_INFOPLIST_FILE:\s*NO/);
  assert.match(projectYml, /PRODUCT_NAME:\s*XamReader/);
  const wvc = read('ios-app/Sources/WebViewController.swift');
  assert.match(wvc, /xrDownload/);
  assert.match(wvc, /xrTheme/);
  assert.match(wvc, /allowsPictureInPictureMediaPlayback\s*=\s*true/);
  assert.ok(fs.existsSync(path.join(ROOT, 'ios-app/Assets.xcassets/AppIcon.appiconset/AppIcon.png')), 'Missing 1024x1024 iOS AppIcon.png');

  const ci = read('.github/workflows/test.yml');
  assert.match(ci, /node-version:\s*22/);
  assert.match(ci, /npm test/);
});

test('sw.js parses cleanly, caches modular assets, and has no Date.now() cache leak', () => {
  const sw = read('sw.js');
  assert.doesNotMatch(sw, /Date\.now\s*\(/, 'sw.js must not use Date.now() for CACHE_NAME');
  assert.doesNotThrow(() => new vm.Script(sw, { filename: 'sw.js' }));
  for (const asset of ['/styles.css', '/js/zip.js', '/js/ui-enhance.js', '/js/hls-loader.js']) {
    assert.ok(sw.includes(asset), `sw.js STATIC_ASSETS missing ${asset}`);
  }
});

test('index.html, styles.css, and js/*.js compile cleanly, all DOM IDs & icon names are valid, and all v2.1–v3.0 features exist', () => {
  const html = read('index.html');
  const css = read('styles.css');
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/styles\.css">/i, 'index.html must link external /styles.css');

  // 1. Kiểm tra cú pháp toàn bộ thẻ <script> (hỗ trợ cả classic và ES module) và các module trong js/*.js
  const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 2, 'Expected bootstrap and main script blocks');
  scriptMatches.forEach((m, idx) => {
    const attrs = m[1] || '';
    const code = m[2] || '';
    if (/type\s*=\s*["']module["']/i.test(attrs)) {
      assert.doesNotThrow(() => {
        execFileSync(process.execPath, ['--input-type=module', '--check'], { input: code, stdio: 'pipe' });
      }, `Syntax error in index.html module script #${idx}`);
    } else {
      assert.doesNotThrow(() => new vm.Script(code, { filename: `index.html#script-${idx}` }));
    }
  });
  for (const modRel of ['js/zip.js', 'js/ui-enhance.js', 'js/hls-loader.js']) {
    const modCode = read(modRel);
    assert.doesNotThrow(() => {
      execFileSync(process.execPath, ['--input-type=module', '--check'], { input: modCode, stdio: 'pipe' });
    }, `Syntax error in ${modRel}`);
  }

  const mainScript = scriptMatches[scriptMatches.length - 1][2];

  // 2. Kiểm tra toàn bộ ID tĩnh được truy vấn bởi $('#...') tồn tại trong HTML
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const queriedIds = [...mainScript.matchAll(/\$\('#([a-zA-Z0-9_-]+)'\)/g)].map((m) => m[1]);
  const dynamicIds = new Set(['st-retry', 'st-open', 'st-auto']);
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

  // 4. Kiểm tra đầy đủ tính năng v2.1 + bộ nâng cấp tìm kiếm & hiệu năng
  assert.match(css, /html\[data-theme="dark"\]/, 'Missing Dark theme');
  assert.match(css, /html\[data-theme="sepia"\]/, 'Missing Sepia theme');
  assert.match(css, /--post-fs:/, 'Missing adjustable font size CSS var');
  assert.match(css, /content-visibility:\s*auto/, 'Missing content-visibility: auto performance CSS');
  assert.match(mainScript, /raiseOv\(/, 'Missing dynamic overlay z-index fix');
  assert.match(mainScript, /isPostOrGotoUrl/, 'Missing /posts redirect handler');
  assert.match(mainScript, /Promise\.allSettled\(\s*archiveDomains\.map/, 'Missing parallel Wayback recovery');
  assert.match(mainScript, /stopSearch/, 'Missing search cancellation');
  assert.match(mainScript, /seq !== fReqSeq/, 'Missing forum box race condition guard');
  assert.match(mainScript, /setupCollapsibleBlockquotes/, 'Missing collapsible blockquote feature');
  assert.match(mainScript, /r-author-sel/, 'Missing author filter');
  assert.match(mainScript, /#g-stop/, 'Missing gallery stop scan button');
  assert.match(mainScript, /#g-op-only/, 'Missing Gallery OP-only filter');
  assert.match(mainScript, /#lb-jump-post/, 'Missing Lightbox jump-to-post feature');
  assert.match(mainScript, /const offlineDB =/, 'Missing IndexedDB offline thread cache');
  assert.match(mainScript, /flushGalleryBatch/, 'Missing chunked rAF gallery rendering');
  assert.match(mainScript, /p\.set\('grouped', '1'\)/, 'Missing XenForo grouped=1 search fix');
  assert.match(mainScript, /addEventListener\('wheel'/, 'Missing mouse wheel zoom');
  assert.match(mainScript, /buildBackupPayload/, 'Missing JSON backup export');
  assert.match(mainScript, /importBackupPayload/, 'Missing JSON backup import');

  // 5. Chống tái diễn lỗi cuộn chuột desktop & lỗi tìm kiếm 0 kết quả (v2.2.1)
  assert.match(css, /html\s*\{[^}]*overflow-x:\s*clip;/, 'html must use overflow-x: clip (not hidden) for desktop mouse wheel');
  assert.doesNotMatch(css, /html,\s*body\s*\{[^}]*overflow-x:\s*hidden/, 'Must NOT set overflow-x: hidden on html, body together');
  assert.doesNotMatch(css, /html,\s*body\s*\{[^}]*overscroll-behavior-y:\s*none/, 'Must NOT block wheel chaining on html, body');
  assert.match(css, /\.g-scroll\s*\{[^}]*min-height:\s*0;/, '.g-scroll inside flex overlay must set min-height: 0');
  const bodyLockWrites = mainScript.match(/document\.body\.style\.overflow\s*=/g) || [];
  assert.equal(bodyLockWrites.length, 1, 'document.body.style.overflow should only be mutated inside syncBodyLock()');
  assert.match(mainScript, /const syncBodyLock =/, 'Missing syncBodyLock helper');
  assert.doesNotMatch(mainScript, /cdx\/search\/cdx\?url=[^`'"]+\/threads\/\*[^&`'"]+\*/, 'Invalid Wayback CDX middle wildcard /threads/*word*');
  assert.doesNotMatch(mainScript, /fastLatest=true/, 'Wayback CDX fastLatest=true breaks matchType=prefix queries');
  assert.doesNotMatch(mainScript, /\(site:xamvn\.[^)]+OR\s+site:xamvn\./, 'Parenthesized multi-OR site: chain breaks Yahoo/DDG/Brave');

  // 6. Tự động dò domain & hỗ trợ dual-route /r/ + /box/ + /threads/ (v2.3)
  assert.match(mainScript, /async function autoResolveDomain/, 'Missing autoResolveDomain failover engine');
  assert.match(mainScript, /\/api\/resolve-domain/, 'Missing /api/resolve-domain API integration');
  assert.match(mainScript, /const isXenForoHtml =/, 'Missing XenForo HTML verification');
  assert.match(mainScript, /const isXamThreadPath =/, 'Missing dual-route thread URL matcher');
  assert.match(mainScript, /function syncForumBoxesFromHtml/, 'Missing automatic homepage forum box sync');
  assert.match(mainScript, /xamvn\.com\/r\//, 'Missing xamvn.com /r/ Wayback archive search');

  // 7. Google Search nhúng (CMTV/[XB]) + JSONP trình duyệt + widget chính thức + quét box 2 đợt (v2.4)
  assert.match(mainScript, /function extractGoogleCseCx/, 'Missing extractGoogleCseCx helper');
  assert.match(mainScript, /function parseGoogleCseConfig/, 'Missing parseGoogleCseConfig helper');
  assert.match(mainScript, /function fetchGoogleCseJsonp/, 'Missing client-side Google CSE JSONP fetcher');
  assert.match(mainScript, /async function runBrowserGcseWidget/, 'Missing official browser GCSE widget runtime');
  assert.match(mainScript, /includeWidgets:\s*true/, 'Missing homepage widget parsing in box scan');

  // 8. Tăng tốc tải ảnh & video, đính kèm auth POST /api/img, fast-lane theo host & fallback video (v2.5)
  assert.match(html, /rel="preconnect"\s+href="https:\/\/wsrv\.nl"/, 'Missing wsrv.nl preconnect hint');
  assert.match(css, /@keyframes tile-shimmer/, 'Missing tile shimmer CSS');
  assert.match(mainScript, /img:\s*store\.get\('img',\s*'auto'\)/, 'Default img mode should be auto');
  assert.match(mainScript, /thumbs:\s*store\.get\('thumbs',\s*true\)/, 'Default thumbs mode should be true');
  assert.doesNotMatch(mainScript, /set\('img',\s*'direct'\)/, 'Must NOT force legacy img=direct on startup');
  assert.doesNotMatch(mainScript, /set\('thumbs',\s*false\)/, 'Must NOT force legacy thumbs=false on startup');
  assert.match(mainScript, /v25_media_migrated/, 'Missing one-time v2.5 media settings migration');
  assert.match(mainScript, /function isDirectVideoUrl/, 'Missing isDirectVideoUrl helper');
  assert.match(mainScript, /function decodeXfProxyImageUrl/, 'Missing decodeXfProxyImageUrl helper');
  assert.match(mainScript, /function buildMediaChain/, 'Missing buildMediaChain helper');
  assert.match(mainScript, /async function fetchAuthMediaBlob/, 'Missing fetchAuthMediaBlob helper');
  assert.match(mainScript, /function recordMediaOutcome/, 'Missing recordMediaOutcome host fast-lane');
  assert.match(mainScript, /function buildVideoModes/, 'Missing buildVideoModes video fallback planner');
  assert.match(mainScript, /#vm-mode/, 'Missing manual video source toggle button');
  assert.match(mainScript, /#lb-spin/, 'Missing Lightbox loading indicator');

  // 9. Toàn diện v3.0: Desktop Sidebar + Split-View, Compact/Masonry/ZIP, Filmstrip/Vertical Feed, Infinite Scroll, Watchlist, HLS/Speed/Download
  assert.match(css, /@media\s*\(min-width:\s*1024px\)/, 'Missing desktop >=1024px sidebar & split-view media query');
  assert.match(css, /body\.split-open\s+#rdr/, 'Missing Desktop Split-View Reader CSS');
  assert.match(css, /\.grid\.compact/, 'Missing Gallery compact mode CSS');
  assert.match(css, /\.grid\.masonry/, 'Missing Gallery true aspect ratio Masonry CSS');
  assert.match(css, /\.lb-strip/, 'Missing Lightbox filmstrip CSS');
  assert.match(css, /\.lb-feed/, 'Missing Lightbox continuous vertical feed CSS');
  assert.match(css, /\.g-head-wrap\.head-min/, 'Missing auto-hide secondary header CSS');
  assert.match(css, /\.r-page-sep/, 'Missing Reader infinite scroll page divider CSS');
  assert.match(mainScript, /import\s+\{\s*buildZipBlob\s*\}\s+from\s+'\/js\/zip\.js'/, 'Missing zip.js module import');
  assert.match(mainScript, /import\s+\{[^}]*highlightKeywords[^}]*\}\s+from\s+'\/js\/ui-enhance\.js'/, 'Missing ui-enhance.js module import');
  assert.match(mainScript, /import\s+\{[^}]*attachHlsVideo[^}]*\}\s+from\s+'\/js\/hls-loader\.js'/, 'Missing hls-loader.js module import');
  assert.match(mainScript, /async function appendNextReaderPage/, 'Missing Reader infinite scroll auto-append');
  assert.match(mainScript, /async function checkSavedUpdates/, 'Missing Watchlist new-pages checker');
  assert.match(mainScript, /function renderLbStrip/, 'Missing Lightbox filmstrip renderer');
  assert.match(mainScript, /function toggleLbFeed/, 'Missing Lightbox continuous vertical feed toggle');
  assert.match(mainScript, /#vm-speed/, 'Missing Video playback speed toggle');
  assert.match(mainScript, /#vm-dl/, 'Missing Video download button');
  assert.match(mainScript, /#g-sel-zip/, 'Missing Gallery bulk ZIP download handler');
});

test('search helpers: Bing base64url padding, Yahoo /RU=/ redirect, Vietnamese whole-word matching, and Google CSE parsers', () => {
  const html = read('index.html');
  const extractFn = (name) => {
    const m = html.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, `Could not extract ${name} from index.html`);
    return m[0];
  };

  const sandbox = { atob: global.atob };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      'decodeSearchRedirectUrl',
      'normalizeViSearch',
      'hasWholeWord',
      'extractGoogleCseCx',
      'parseGoogleCseConfig',
      'parseGoogleCseJsonp',
      'cleanSearchTitle',
      'slugToTitle',
    ].map(extractFn).join('\n'),
    sandbox,
  );

  // Bing base64url WITHOUT '=' padding (len % 4 !== 0) — previously threw in atob()!
  const targetUrl = 'https://xamvn.work/threads/hai-sapa-tv.123456/';
  const unpadded = Buffer.from(targetUrl).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.notEqual(unpadded.length % 4, 0, 'Test URL should have unpadded base64url length');
  assert.equal(
    sandbox.decodeSearchRedirectUrl(`https://www.bing.com/ck/a?!&&p=123&u=a1${unpadded}&ntb=1`),
    targetUrl,
  );
  assert.equal(
    sandbox.decodeSearchRedirectUrl(`https://www.bing.com/ck/a?u=a1${encodeURIComponent(unpadded + '==')}`),
    targetUrl,
  );

  // Yahoo /RU=.../RE= redirect
  assert.equal(
    sandbox.decodeSearchRedirectUrl(`https://r.search.yahoo.com/_ylt=1/RU=${encodeURIComponent(targetUrl)}/RE=1700000000/RO=10`),
    targetUrl,
  );

  // DuckDuckGo uddg= redirect
  assert.equal(
    sandbox.decodeSearchRedirectUrl(`https://duckduckgo.com/l/?uddg=${encodeURIComponent(targetUrl)}`),
    targetUrl,
  );

  // Whole-word Vietnamese matching: "hai" MUST NOT match inside "phải" or "khai"
  const falsePositiveTitle = sandbox.normalizeViSearch('2k8 tuổi ăn tuổi lớn phải khai báo');
  assert.equal(sandbox.hasWholeWord(falsePositiveTitle, 'hai'), false);

  const realTitle = sandbox.normalizeViSearch('Review Hải Sapa TV mới nhất');
  assert.equal(sandbox.hasWholeWord(realTitle, 'hai'), true);
  assert.equal(sandbox.hasWholeWord(realTitle, 'sapa'), true);
  assert.equal(sandbox.hasWholeWord(realTitle, 'hai sapa'), true);

  // Google CSE cx extraction: CMTV/XF2A-GoogleSearch exact template (var cx = "..."; gcse.src = '...cse.js?cx=' + cx;)
  const cmtvHtml = `<script>(function(){ var cx = "012345678901234567890:abcdefghijk"; var gcse = document.createElement('script'); gcse.src = 'https://cse.google.com/cse.js?cx=' + cx; })();</script>`;
  assert.equal(sandbox.extractGoogleCseCx(cmtvHtml), '012345678901234567890:abcdefghijk');
  assert.equal(
    sandbox.extractGoogleCseCx('<script async src="https://cse.google.com/cse.js?cx=a1b2c3d4e5f678901"></script>'),
    'a1b2c3d4e5f678901',
  );
  assert.equal(
    sandbox.extractGoogleCseCx('{"cx":"partner-pub-8993703457585266:4862972284"}'),
    'partner-pub-8993703457585266:4862972284',
  );
  assert.equal(sandbox.extractGoogleCseCx('<div data-cx="b7f1234567890abcd"></div>'), 'b7f1234567890abcd');

  // parseGoogleCseConfig & parseGoogleCseJsonp
  const mockCseJs = `(function(){google.search.cse.api({"cse_token":"AEXjvh:1780352662","cselibVersion":"2e704d61e1b5a4d1","exp":["cc","apo"]});})();`;
  assert.deepEqual({ ...sandbox.parseGoogleCseConfig(mockCseJs) }, {
    tok: 'AEXjvh:1780352662',
    ver: '2e704d61e1b5a4d1',
    exp: 'cc,apo',
  });
  const parsedJsonp = sandbox.parseGoogleCseJsonp('/*O_o*/\ncb({"results":[{"unescapedUrl":"https://xamvn.help/threads/319370/"}]});');
  assert.equal(parsedJsonp.results[0].unescapedUrl, 'https://xamvn.help/threads/319370/');

  // cleanSearchTitle: breadcrumb dính liền chữ hoa + hậu tố "Xamvn - Cộng Đồng Xe Ôm" + Page N
  assert.equal(
    sandbox.cleanSearchTitle('xamvn.com - r - thang-nao-co-info-em-phuong-linh-nayCó hình - Thằng nào có info em phương linh này không ?'),
    'Có hình - Thằng nào có info em phương linh này không ?',
  );
  assert.equal(
    sandbox.cleanSearchTitle('Có video - Cảnh nóng Rima Thanh Vy | Xamvn - Cộng Đồng Xe Ôm'),
    'Có video - Cảnh nóng Rima Thanh Vy',
  );
  assert.equal(
    sandbox.cleanSearchTitle('Có ảnh - Tú Anh Gymer nè ae ơi | Page 5 - Xamvn'),
    'Có ảnh - Tú Anh Gymer nè ae ơi',
  );

  // slugToTitle: numeric-only thread IDs on xamvn.help
  assert.equal(sandbox.slugToTitle('319370'), 'Chủ đề #319370');
  assert.equal(sandbox.slugToTitle('hai-sapa-tv.12345'), 'Hai Sapa Tv');
});

test('media helpers (v2.5): video URL detection, proxy.php decode, auth attachment chain, host fast-lane, and video mode planning', () => {
  const html = read('index.html');
  const extractFn = (name) => {
    const m = html.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, `Could not extract ${name} from index.html`);
    return m[0];
  };

  let mockCookie = 'xf_user=1%2Cabc';
  const cfg = { domain: 'https://xamvn.help', proxy: '/api/proxy', key: '', img: 'auto', thumbs: true };
  const hostOf = (u) => String(u).replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  const isXamUrl = (u) => {
    const h = hostOf(u).toLowerCase();
    return !h || h === hostOf(cfg.domain).toLowerCase() || /(^|\.)(xamvn|xamvl)\./i.test(h);
  };
  const sandbox = {
    cfg,
    hostOf,
    isXamUrl,
    imgApi: () => '/api/img',
    cookieHeader: () => mockCookie,
    mediaHostStats: new Map(),
    imgTried: new WeakMap(),
    imgLoadTokenSeq: 0,
    fetchAuthMediaBlob: async () => '',
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    [
      'isDirectVideoUrl',
      'decodeXfProxyImageUrl',
      'isPlaceholderImgUrl',
      'pickFirstSrcsetUrl',
      'isXamAuthMedia',
      'srcFor',
      'recordMediaOutcome',
      'buildMediaChain',
      'applyMediaStep',
      'buildVideoModes',
    ].map(extractFn).join('\n'),
    sandbox,
  );

  // 1. Direct video URL detection (including XenForo attachments & /data/video/)
  assert.equal(sandbox.isDirectVideoUrl('https://cdn.example/clip.mp4?token=1'), true);
  assert.equal(sandbox.isDirectVideoUrl('https://xamvn.help/attachments/quay-len-mp4.88123/'), true);
  assert.equal(sandbox.isDirectVideoUrl('https://xamvn.help/data/video/12/12345.mp4'), true);
  assert.equal(sandbox.isDirectVideoUrl('https://cdn.example/stream/index.m3u8'), true);
  assert.equal(sandbox.isDirectVideoUrl('https://www.youtube.com/embed/dQw4w9WgXcQ'), false);

  // 2. XenForo proxy.php decoding
  assert.equal(
    sandbox.decodeXfProxyImageUrl('https://xamvn.help/proxy.php?image=https%3A%2F%2Fi.imgur.com%2Fabc.jpg&hash=deadbeef'),
    'https://i.imgur.com/abc.jpg',
  );
  assert.equal(sandbox.decodeXfProxyImageUrl('https://xamvn.help/proxy.php?image=javascript%3Aalert(1)'), '');

  // 3. Spacer / placeholder filtering & srcset picker
  assert.equal(sandbox.isPlaceholderImgUrl('https://xamvn.help/styles/clear.png'), true);
  assert.equal(sandbox.isPlaceholderImgUrl('https://cdn.example/blank.gif'), true);
  assert.equal(sandbox.isPlaceholderImgUrl('https://cdn.example/photo.jpg'), false);
  assert.equal(sandbox.pickFirstSrcsetUrl('https://cdn.example/a-400.jpg 400w, https://cdn.example/a-800.jpg 800w'), 'https://cdn.example/a-400.jpg');

  // 4. Xamvn attachment & public media: grid uses /api/img (thumbOwn) first to pass Cloudflare/ISP blocks, NEVER wsrv.nl!
  const attItem = {
    url: 'https://xamvn.help/attachments/secret-jpg.555/',
    thumb: 'https://xamvn.help/data/attachments/0/555-abc.jpg',
  };
  const gridAttChain = [...sandbox.buildMediaChain(attItem, true)];
  assert.equal(gridAttChain[0].kind, 'thumbOwn');
  assert.equal(gridAttChain[0].rawUrl, attItem.thumb);
  assert.equal(gridAttChain[1].kind, 'thumbDirect');
  assert.equal(gridAttChain[2].kind, 'auth');
  assert.equal(gridAttChain[2].useAuth, true);
  assert.ok(gridAttChain.every((s) => s.kind !== 'wsrv' && s.kind !== 'wsrvT'), 'Xamvn media MUST skip wsrv.nl');

  // Public Xamvn image (/data/attachments/...) goes straight to own -> direct (never wsrv.nl)
  const pubXamChain = [...sandbox.buildMediaChain({ url: 'https://xamvn.help/data/attachments/0/123.jpg' }, true)];
  assert.deepEqual(pubXamChain.map((s) => s.kind), ['own', 'direct']);

  // Guest xf_csrf cookie alone MUST NOT trigger uncached POST auth mode
  mockCookie = 'xf_csrf=guest_token_only';
  const guestAttChain = [...sandbox.buildMediaChain(attItem, false)];
  assert.equal(guestAttChain[0].kind, 'own');
  assert.ok(guestAttChain.every((s) => !s.useAuth), 'Guest xf_csrf alone must not force POST auth');
  mockCookie = 'xf_user=1%2Cabc';

  // Fullscreen on logged-in auth attachment starts directly with auth POST
  const fullAttChain = [...sandbox.buildMediaChain(attItem, false)];
  assert.equal(fullAttChain[0].kind, 'auth');
  assert.equal(fullAttChain[0].useAuth, true);
  assert.equal(fullAttChain[1].kind, 'own');

  // 5. External images in auto mode: grid compresses via wsrvT, GIF skips wsrvT, direct mode STILL has fallbacks
  const extChain = [...sandbox.buildMediaChain({ url: 'https://i.ibb.co/pic.jpg', altUrl: 'https://xamvn.help/proxy.php?image=x' }, true)];
  assert.deepEqual(extChain.slice(0, 4).map((s) => s.kind), ['wsrvT', 'direct', 'wsrv', 'own']);
  assert.ok(extChain.some((s) => s.rawUrl === 'https://xamvn.help/proxy.php?image=x'), 'Should keep altUrl fallback');

  const gifChain = [...sandbox.buildMediaChain({ url: 'https://i.imgur.com/anim.gif' }, true)];
  assert.ok(!gifChain.some((s) => s.kind === 'wsrvT'), 'Animated GIF must skip WebP thumbnail compression');

  cfg.img = 'direct';
  const directChain = [...sandbox.buildMediaChain({ url: 'https://i.ibb.co/pic2.jpg' }, true)];
  assert.deepEqual(directChain.map((s) => s.kind), ['direct', 'wsrvT', 'own']);
  cfg.img = 'auto';

  // 6. Per-host fast-lane promotes working source to slot 0 after failures on that host (including normalized thumb/wsrv variants)
  sandbox.recordMediaOutcome('https://slow.host/1.jpg', 'wsrvT', false);
  sandbox.recordMediaOutcome('https://slow.host/1.jpg', 'direct', false);
  sandbox.recordMediaOutcome('https://slow.host/1.jpg', 'own', true);
  const fastChain = [...sandbox.buildMediaChain({ url: 'https://slow.host/2.jpg' }, true)];
  assert.equal(fastChain[0].kind, 'own', 'Fast-lane should promote working source for same host');
  assert.ok(!fastChain.some((s) => s.kind === 'wsrv'), 'Should skip duplicate wsrv after wsrvT failed on host');

  // 7. Regression guard: mid-retry host reordering MUST NOT skip 'own' fallback!
  sandbox.recordMediaOutcome('https://mixed.host/a.jpg', 'wsrvT', false);
  sandbox.recordMediaOutcome('https://mixed.host/a.jpg', 'wsrv', false);
  sandbox.recordMediaOutcome('https://mixed.host/a.jpg', 'direct', false);
  sandbox.recordMediaOutcome('https://mixed.host/poster.jpg', 'direct', true); // sets prefer='direct'
  const fakeImg = { dataset: { a: '0', mkind: 'direct', mraw: 'https://mixed.host/blocked.jpg' }, src: '' };
  const triedKinds = ['direct'];
  sandbox.recordMediaOutcome('https://mixed.host/blocked.jpg', 'direct', false); // clears prefer, re-sorts 'own' to index 0!
  let exhausted = false;
  while (sandbox.applyMediaStep(fakeImg, { url: 'https://mixed.host/blocked.jpg' }, 1, true, () => { exhausted = true; })) {
    triedKinds.push(fakeImg.dataset.mkind);
  }
  assert.equal(exhausted, true);
  assert.ok(triedKinds.includes('own'), `Expected fallback to try 'own' despite host re-sort, got: ${triedKinds.join(',')}`);
  assert.equal(new Set(triedKinds).size, triedKinds.length, 'Must not repeat already-tried sources');

  // 8. Video mode planning: Xamvn videos & attachments prefer Range-chunked proxy first, with auth fallback when logged in
  assert.deepEqual([...sandbox.buildVideoModes('https://cdn.example/v.mp4')], ['direct', 'proxy']);
  assert.deepEqual([...sandbox.buildVideoModes('https://slow.host/v.mp4')], ['proxy', 'direct']);
  assert.deepEqual([...sandbox.buildVideoModes('https://xamvn.help/data/video/12/clip.mp4')], ['proxy', 'direct']);
  assert.deepEqual([...sandbox.buildVideoModes('https://xamvn.help/attachments/clip-mp4.99/')], ['proxy', 'auth', 'direct']);
  mockCookie = 'xf_csrf=guest_only';
  assert.deepEqual([...sandbox.buildVideoModes('https://xamvn.help/attachments/clip-mp4.99/')], ['proxy', 'direct']);
  mockCookie = '';
  assert.deepEqual([...sandbox.buildVideoModes('https://xamvn.help/attachments/clip-mp4.99/')], ['proxy', 'direct']);
});

test('multi-domain legacy search & auto-rebase (v2.5.1): searches xamvn.help + old domains and rebases links & media to live domain', () => {
  const html = read('index.html');
  const extractFn = (name) => {
    const m = html.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, `Could not extract ${name} from index.html`);
    return m[0];
  };

  assert.match(html, /const LEGACY_THREAD_DOMAINS =/, 'Missing LEGACY_THREAD_DOMAINS list');
  assert.match(html, /function buildMultiDomainSearchPlan/, 'Missing buildMultiDomainSearchPlan');
  assert.match(html, /function cleanSearchSnippet/, 'Missing cleanSearchSnippet');
  assert.match(html, /function rebaseMediaUrl/, 'Missing rebaseMediaUrl');

  const cfg = { domain: 'https://xamvn.help', threadRoute: '/threads/' };
  const hostOf = (u) => String(u).replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
  const originOf = (u) => (String(u).match(/^https?:\/\/[^/]+/i) || [''])[0];
  const isXamUrl = (u) => {
    const h = hostOf(u).toLowerCase();
    return !h || h === hostOf(cfg.domain).toLowerCase() || /(^|\.)(xamvn|xamvl)\./i.test(h);
  };
  const legacyMatch = html.match(/const LEGACY_THREAD_DOMAINS = \[[\s\S]*?\];/);
  assert.ok(legacyMatch, 'Could not extract LEGACY_THREAD_DOMAINS');

  const sandbox = {
    cfg,
    hostOf,
    originOf,
    isXamUrl,
    encodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    legacyMatch[0] + '\n' + [
      'rebase',
      'rebaseMediaUrl',
      'cleanSearchSnippet',
      'buildMultiDomainSearchPlan',
    ].map(extractFn).join('\n'),
    sandbox,
  );

  // 1. Multi-domain search plan covers current domain + top legacy indexes (xamvn.team, xamvn.blog, xamvn.work) in Wave 1 and deeper legacy domains in Wave 2
  const plan = sandbox.buildMultiDomainSearchPlan('phuong linh', 'xamvn.help', ['https://xamvn.custom'], false);
  const w1Urls = [...plan.wave1].map((e) => decodeURIComponent(e.url));
  const w2Urls = [...plan.wave2].map((e) => decodeURIComponent(e.url));
  assert.ok(w1Urls.some((u) => u.includes('site:xamvn.help phuong linh') && u.includes('bing.com')), 'Wave 1 must search current domain on Bing');
  assert.ok(w1Urls.some((u) => u.includes('site:xamvn.team phuong linh') && u.includes('bing.com')), 'Wave 1 must search xamvn.team on Bing');
  assert.ok(w1Urls.some((u) => u.includes('site:xamvn.team phuong linh') && u.includes('brave.com')), 'Wave 1 must search xamvn.team on Brave');
  assert.ok(w1Urls.some((u) => u.includes('site:xamvn.blog phuong linh')), 'Wave 1 must search xamvn.blog');
  assert.ok(w1Urls.some((u) => u.includes('site:xamvn.work phuong linh')), 'Wave 1 must search xamvn.work');
  assert.ok(w1Urls.some((u) => u.includes('"Cộng Đồng Xe Ôm" phuong linh')), 'Wave 1 must include brand query for arbitrary legacy TLDs');
  assert.ok(w2Urls.some((u) => u.includes('site:xamvn.vc phuong linh')), 'Wave 2 must sweep xamvn.vc');
  assert.ok(w2Urls.some((u) => u.includes('site:xamvn.skin phuong linh')), 'Wave 2 must sweep xamvn.skin');
  assert.ok(w2Urls.some((u) => u.includes('site:xamvn.custom phuong linh')), 'Wave 2 must include custom fallback mirrors');

  // 2. Clean Google Search boilerplate snippets from indexed Xamvn pages
  assert.equal(
    sandbox.cleanSearchSnippet('Google search. Google will find everything related to given search query on forum: threads, users, profile posts and so on... Review chuẩn bài này!'),
    'Review chuẩn bài này!',
  );
  assert.equal(
    sandbox.cleanSearchSnippet('Google search. Google will find everything related to given search query on forum: threads, users, profile posts and so on...'),
    '',
  );

  // 3. Rebase automatically routes ALL legacy domain threads & index.php? URLs to current live domain (xamvn.help)
  assert.equal(sandbox.rebase('https://xamvn.team/threads/210066/latest'), 'https://xamvn.help/threads/210066/latest');
  assert.equal(sandbox.rebase('https://xamvn.blog/threads/177799/'), 'https://xamvn.help/threads/177799/');
  assert.equal(sandbox.rebase('https://www.xamvn.work/index.php?threads/58277/'), 'https://xamvn.help/threads/58277/');
  assert.equal(sandbox.rebase('https://xamvn.skin/posts/998877/'), 'https://xamvn.help/posts/998877/');
  assert.equal(sandbox.rebase('https://xamvn.com/r/bai-cu.999999/'), 'https://xamvn.com/r/bai-cu.999999/');

  // 4. Rebase legacy internal media URLs to current live domain so auth cookies stay same-site
  assert.equal(sandbox.rebaseMediaUrl('https://xamvn.team/attachments/anh-dep.12345/'), 'https://xamvn.help/attachments/anh-dep.12345/');
  assert.equal(sandbox.rebaseMediaUrl('https://xamvn.blog/data/attachments/0/12345.jpg'), 'https://xamvn.help/data/attachments/0/12345.jpg');
  assert.equal(sandbox.rebaseMediaUrl('https://xamvn.work/data/video/5/555.mp4'), 'https://xamvn.help/data/video/5/555.mp4');
  assert.equal(sandbox.rebaseMediaUrl('https://i.imgur.com/abc.jpg'), 'https://i.imgur.com/abc.jpg');
});

test('v3.0 modules: js/zip.js builds valid ZIP Store archive with CRC32 and filename deduplication', async () => {
  const { pathToFileURL } = require('node:url');
  const zipMod = await import(pathToFileURL(path.join(ROOT, 'js/zip.js')).href);

  // CRC32 standard test vector ("123456789" -> 0xCBF43926)
  const enc = new TextEncoder();
  assert.equal(zipMod.crc32(enc.encode('123456789')), 0xCBF43926);

  // Filename sanitization & deduplication
  const used = new Set();
  assert.equal(zipMod.sanitizeZipName('a/b:c*?.jpg', 0, used), 'a_b_c_.jpg');
  assert.equal(zipMod.sanitizeZipName('photo.png', 1, used), 'photo.png');
  assert.equal(zipMod.sanitizeZipName('photo.png', 2, used), 'photo_2.png');

  // Build valid ZIP archive containing 2 entries with duplicate names
  const bytes = zipMod.buildZipBytes([
    { name: 'anh.jpg', data: enc.encode('hello-image-1') },
    { name: 'anh.jpg', data: enc.encode('hello-image-22') },
  ]);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Local File Header signature PK\x03\x04
  assert.equal(dv.getUint32(0, true), 0x04034B50);
  // End of Central Directory signature PK\x05\x06 at tail - 22
  const eocdOff = bytes.byteLength - 22;
  assert.equal(dv.getUint32(eocdOff, true), 0x06054B50);
  assert.equal(dv.getUint16(eocdOff + 8, true), 2, 'EOCD total entries should be 2');
  assert.equal(dv.getUint16(eocdOff + 10, true), 2);
  // Verify Central Directory contains both anh.jpg and anh_2.jpg
  const cdOff = dv.getUint32(eocdOff + 16, true);
  assert.equal(dv.getUint32(cdOff, true), 0x02014B50);
  const rawAscii = Buffer.from(bytes).toString('utf8');
  assert.ok(rawAscii.includes('anh.jpg'));
  assert.ok(rawAscii.includes('anh_2.jpg'));
});

test('v3.0 modules: js/ui-enhance.js handles prefix colors, Vietnamese diacritic-insensitive highlighting (XSS-safe), filters & watchlist diff', async () => {
  const { pathToFileURL } = require('node:url');
  const ui = await import(pathToFileURL(path.join(ROOT, 'js/ui-enhance.js')).href);

  // Title prefix extraction from web/CSE titles
  assert.deepEqual(ui.splitTitlePrefix('Có ảnh - Review em gái Hà Nội'), { prefix: 'Có ảnh', title: 'Review em gái Hà Nội' });
  assert.deepEqual(ui.splitTitlePrefix('Review: Đánh giá quán mới'), { prefix: 'Review', title: 'Đánh giá quán mới' });
  assert.deepEqual(ui.splitTitlePrefix('Tiêu đề bình thường'), { prefix: '', title: 'Tiêu đề bình thường' });

  // Prefix semantic classification
  assert.equal(ui.classifyPrefix('Có hình'), 'img');
  assert.equal(ui.classifyPrefix('Có video'), 'vid');
  assert.equal(ui.classifyPrefix('Review'), 'rev');
  assert.equal(ui.classifyPrefix('Thắc mắc'), 'ask');
  assert.equal(ui.classifyPrefix('Domain cũ'), 'leg');
  assert.equal(ui.classifyPrefix('Lưu trữ'), 'arc');
  assert.equal(ui.classifyPrefix('Google Xamvn'), 'cse');

  // Vietnamese highlight preserves original diacritics & escapes HTML safely
  const hl = ui.highlightKeywords('Review Hải Sapa TV <script>alert(1)</script>', 'hai sapa');
  assert.ok(hl.includes('<mark class="hl">Hải</mark>'), `Expected highlighted Hải, got: ${hl}`);
  assert.ok(hl.includes('<mark class="hl">Sapa</mark>'), `Expected highlighted Sapa, got: ${hl}`);
  assert.ok(!hl.includes('<script>'), 'highlightKeywords MUST escape raw HTML tags');
  assert.ok(hl.includes('&lt;script&gt;'));

  // Quick search filter chips
  const items = [
    { title: 'Có ảnh bộ mới', prefix: 'Có hình', _sameDomain: true, _origHost: 'xamvn.help' },
    { title: 'Thảo luận kinh tế', prefix: 'Hỏi', _sameDomain: true, _origHost: 'xamvn.team' },
    { title: 'Clip cũ ngày xưa', prefix: 'Domain cũ', _sameDomain: true, _origHost: 'xamvn.blog' },
  ];
  assert.equal(ui.filterSearchResults(items, 'all', 'xamvn.help').length, 3);
  assert.equal(ui.filterSearchResults(items, 'media', 'xamvn.help').length, 2);
  assert.equal(ui.filterSearchResults(items, 'current', 'xamvn.help').length, 1);
  assert.equal(ui.filterSearchResults(items, 'legacy', 'xamvn.help').length, 2);

  // Watchlist diff calculation
  assert.deepEqual(ui.computeWatchlistDiff(3, 5), { knownPages: 3, latestPages: 5, newPages: 2, nextUnreadPage: 4 });
  assert.deepEqual(ui.computeWatchlistDiff(4, 4), { knownPages: 4, latestPages: 4, newPages: 0, nextUnreadPage: 4 });
  assert.deepEqual(ui.computeWatchlistDiff(5, 3), { knownPages: 5, latestPages: 3, newPages: 0, nextUnreadPage: 3 });
});

test('v3.0 modules: js/hls-loader.js detects HLS (.m3u8) URLs accurately', async () => {
  const { pathToFileURL } = require('node:url');
  const hls = await import(pathToFileURL(path.join(ROOT, 'js/hls-loader.js')).href);
  assert.equal(hls.isHlsUrl('https://cdn.example/video/master.m3u8?token=abc'), true);
  assert.equal(hls.isHlsUrl('https://cdn.example/video/index.M3U8'), true);
  assert.equal(hls.isHlsUrl('https://cdn.example/video/clip.mp4'), false);
  assert.doesNotThrow(() => hls.destroyHlsVideo());
});
