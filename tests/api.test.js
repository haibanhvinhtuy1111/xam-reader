const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const lib = require('../api/_lib');
const proxyHandler = require('../api/proxy');
const imgHandler = require('../api/img');
const forumHandler = require('../api/forum');

/** Tạo mock req/res giống Vercel/Node IncomingMessage & ServerResponse */
function createMockReqRes({ method = 'GET', headers = {}, query = {}, body = undefined } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
  req.query = query;
  req.body = body;

  const res = new EventEmitter();
  res.statusCode = 200;
  res.headersSent = false;
  res.writableEnded = false;
  res._headers = {};
  res._chunks = [];

  res.setHeader = (k, v) => { res._headers[k.toLowerCase()] = v; };
  res.getHeader = (k) => res._headers[k.toLowerCase()];
  res.status = (code) => { res.statusCode = code; return res; };
  res.write = (chunk) => {
    res.headersSent = true;
    res._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = (data) => {
    if (data !== undefined) res.write(data);
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
    res.emit('close');
    return res;
  };
  res.json = (obj) => {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(obj));
  };
  res.getText = () => Buffer.concat(res._chunks).toString('utf8');
  res.getJson = () => JSON.parse(res.getText());
  return { req, res };
}

function makeWebStream(chunks) {
  return Readable.toWeb(Readable.from(chunks));
}

function makeResponse({ status = 200, headers = {}, body = '' } = {}) {
  const hdrs = new Headers();
  const setCookieList = [];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'set-cookie' && Array.isArray(v)) {
      v.forEach((sc) => { hdrs.append('set-cookie', sc); setCookieList.push(sc); });
    } else if (k.toLowerCase() === 'set-cookie') {
      hdrs.append('set-cookie', v);
      setCookieList.push(v);
    } else {
      hdrs.set(k, v);
    }
  }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (k) => hdrs.get(k),
      getSetCookie: () => setCookieList,
    },
    body: makeWebStream([buf]),
    text: async () => buf.toString('utf8'),
  };
}

// ══════════ 1. TEST api/_lib.js ══════════

test('isPrivateIp blocks IPv4 & IPv6 private/SSRF ranges and allows public IPs', () => {
  const blocked = [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '127.255.255.254',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1',
    '::ffff:169.254.169.254', '::ffff:0:127.0.0.1', '::127.0.0.1',
    '64:ff9b::127.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b:1::1',
    '2002:7f00:0001::', '2001::1', '2001:db8::1', '100::1',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1',
    '', 'not-an-ip',
  ];
  for (const ip of blocked) {
    assert.equal(lib.isPrivateIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = [
    '1.1.1.1', '8.8.8.8', '104.21.15.20', '172.15.255.255', '172.32.0.1',
    '100.63.255.255', '100.128.0.1', '192.167.1.1',
    '2606:4700:4700::1111', '2001:4860:4860::8888',
    '::ffff:1.1.1.1', '::ffff:0101:0101', '64:ff9b::1.1.1.1', '2002:0101:0101::',
  ];
  for (const ip of allowed) {
    assert.equal(lib.isPrivateIp(ip), false, `Expected ${ip} to be allowed`);
  }
});

test('assertPublic blocks SSRF tricks, credentials, bad ports, mixed DNS records, and enforces ALLOWED_HOSTS', async () => {
  const pubLookup = async () => [{ address: '104.21.15.20' }];
  const mixedLookup = async () => [{ address: '104.21.15.20' }, { address: '127.0.0.1' }];

  await assert.rejects(() => lib.assertPublic('ftp://example.com', { lookup: pubLookup }), /http\/https/);
  await assert.rejects(() => lib.assertPublic('http://user:pass@example.com/', { lookup: pubLookup }), /đăng nhập/);
  await assert.rejects(() => lib.assertPublic('http://example.com:8080/', { lookup: pubLookup }), /Cổng/);
  await assert.rejects(() => lib.assertPublic('http://localhost/', { lookup: pubLookup }), /nội bộ/);
  await assert.rejects(() => lib.assertPublic('http://localhost./', { lookup: pubLookup }), /nội bộ/);
  await assert.rejects(() => lib.assertPublic('http://metadata.google.internal/', { lookup: pubLookup }), /nội bộ/);
  await assert.rejects(() => lib.assertPublic('http://[::1]/', { lookup: pubLookup }), /nội bộ/);
  await assert.rejects(() => lib.assertPublic('http://[::ffff:127.0.0.1]/', { lookup: pubLookup }), /nội bộ/);
  await assert.rejects(() => lib.assertPublic('https://rebinding.example/', { lookup: mixedLookup }), /nội bộ/);

  const okUrl = await lib.assertPublic('https://xamvn.work/threads/test.1/', { lookup: pubLookup });
  assert.equal(okUrl.hostname, 'xamvn.work');

  const prevAllow = process.env.ALLOWED_HOSTS;
  process.env.ALLOWED_HOSTS = 'xamvn.work, web.archive.org';
  try {
    await lib.assertPublic('https://xamvn.work./', { lookup: pubLookup });
    await lib.assertPublic('https://sub.xamvn.work/', { lookup: pubLookup });
    await assert.rejects(() => lib.assertPublic('https://evil.com/', { lookup: pubLookup }), /ALLOWED_HOSTS/);
  } finally {
    if (prevAllow === undefined) delete process.env.ALLOWED_HOSTS;
    else process.env.ALLOWED_HOSTS = prevAllow;
  }
});

test('createAbortGuard ignores req.close and only aborts when res closes prematurely', () => {
  const { req, res } = createMockReqRes({ method: 'POST' });
  const guard = lib.createAbortGuard(res, 5000);

  // Giả lập Node 18/20/22: req phát 'close' sau khi đọc body -> KHÔNG được abort
  req.emit('close');
  assert.equal(guard.signal.aborted, false);
  assert.equal(guard.isClientClosed(), false);

  // Giả lập client ngắt kết nối đột ngột trước khi response kết thúc -> PHẢI abort
  res.emit('close');
  assert.equal(guard.signal.aborted, true);
  assert.equal(guard.isClientClosed(), true);
  guard.cleanup();

  // Trường hợp response hoàn tất bình thường -> res.end() phát 'close' nhưng writableEnded === true
  const { res: res2 } = createMockReqRes({ method: 'POST' });
  const guard2 = lib.createAbortGuard(res2, 5000);
  res2.end('ok');
  assert.equal(guard2.signal.aborted, false);
  assert.equal(guard2.isClientClosed(), false);
  guard2.cleanup();
});

test('parseSetCookie & sameSiteHost handle deletions and site boundaries properly', () => {
  assert.deepEqual(lib.parseSetCookie('xf_user=123%2Cabc; Path=/; HttpOnly'), {
    name: 'xf_user', value: '123%2Cabc', deleted: false, domain: '',
  });
  assert.equal(lib.parseSetCookie('xf_session=abc; Max-Age=0; Path=/').deleted, true);
  assert.equal(lib.parseSetCookie('xf_session=deleted; Expires=Thu, 01 Jan 1970 00:00:01 GMT').deleted, true);
  assert.equal(lib.parseSetCookie('xf_csrf=; Path=/').deleted, true);

  assert.equal(lib.sameSiteHost('xamvn.work', 'www.xamvn.work'), true);
  assert.equal(lib.sameSiteHost('xamvn.work', 'evil.com'), false);
  assert.equal(lib.sameSiteHost('xamvn.work', 'xamvn.work.evil.com'), false);
});

// ══════════ 2. TEST api/proxy.js ══════════

test('api/proxy survives req.close, scopes cookies across cross-site redirects, and enforces 4.2MB limit', async () => {
  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (urlObj, opts) => {
    const u = String(urlObj);
    calls.push({ url: u, headers: opts.headers, signal: opts.signal });
    // Giả lập trường hợp cross-site redirect
    if (u === 'https://1.1.1.1/start') {
      return makeResponse({
        status: 302,
        headers: {
          location: 'https://8.8.8.8/leaked',
          'set-cookie': ['xf_session=new_sess; Path=/', 'old_ck=deleted; Max-Age=0'],
        },
      });
    }
    if (u === 'https://8.8.8.8/leaked') {
      return makeResponse({
        status: 200,
        headers: { 'set-cookie': 'evil_cookie=bad; Path=/' },
        body: '<html>ok</html>',
      });
    }
    if (u === 'https://1.1.1.1/huge') {
      return makeResponse({
        status: 200,
        headers: { 'content-length': '5000000' },
        body: 'x',
      });
    }
    return makeResponse({ status: 200, body: '<html>normal</html>' });
  };

  try {
    // Test 1: Cross-site redirect MUST NOT leak cookies & req.emit('close') MUST NOT abort
    const { req, res } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/start', cookie: 'xf_user=secret123; old_ck=1' },
    });
    const p = proxyHandler(req, res);
    req.emit('close'); // Node 22 fires req.close after body read
    await p;

    assert.equal(res.statusCode, 200);
    assert.equal(res.getHeader('cache-control'), 'no-store, private');
    assert.match(res.getHeader('x-tls-engine'), /^(impit:[a-z0-9]+|native)$/);
    assert.equal(calls.length, 2);
    assert.match(calls[0].headers.cookie, /xf_user=secret123/);
    assert.equal(calls[1].headers.cookie, undefined, 'Cookie MUST NOT leak to cross-site redirect target');
    const json = res.getJson();
    assert.equal(json.cookies.xf_session, 'new_sess');
    assert.equal(json.cookies.old_ck, 'deleted');
    assert.equal(json.cookies.evil_cookie, undefined, 'Third-party Set-Cookie MUST NOT overwrite session');

    // Test 2: >4.2MB rejected with 413 (via Content-Length)
    const { req: req2, res: res2 } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/huge' },
    });
    await proxyHandler(req2, res2);
    assert.equal(res2.statusCode, 413);

    // Test 3: >4.2MB rejected with 413 via streamed chunks (no Content-Length)
    global.fetch = async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null, getSetCookie: () => [] },
      body: makeWebStream([Buffer.alloc(2_500_000, 'a'), Buffer.alloc(2_500_000, 'b')]),
    });
    const { req: reqChunk, res: resChunk } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/chunked-huge' },
    });
    await proxyHandler(reqChunk, resChunk);
    assert.equal(resChunk.statusCode, 413);

    // Test 4: Premature res.close aborts upstream fetch signal cleanly
    let observedAbort = false;
    global.fetch = (_u, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        observedAbort = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
    const { req: reqDisc, res: resDisc } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/slow' },
    });
    const discPromise = proxyHandler(reqDisc, resDisc);
    setTimeout(() => resDisc.emit('close'), 15);
    await discPromise;
    assert.equal(observedAbort, true, 'Upstream fetch MUST abort when client disconnects');

    // Test 5: SSRF rejected with 403
    const { req: req3, res: res3 } = createMockReqRes({
      method: 'POST',
      body: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    await proxyHandler(req3, res3);
    assert.equal(res3.statusCode, 403);
  } finally {
    global.fetch = origFetch;
  }
});

// ══════════ 3. TEST api/img.js ══════════

test('api/img prevents cache poisoning on errors & 206, respects ACCESS_KEY, and awaits stream completely', async () => {
  const origFetch = global.fetch;
  global.fetch = async (urlObj) => {
    const u = String(urlObj);
    if (u.includes('/ok.jpg')) {
      return makeResponse({ status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from('FAKEJPEGDATA') });
    }
    if (u.includes('/range.mp4')) {
      return makeResponse({
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-9/100', 'accept-ranges': 'bytes' },
        body: Buffer.from('0123456789'),
      });
    }
    if (u.includes('/notfound.jpg')) {
      return makeResponse({ status: 404, headers: { 'content-type': 'image/png' }, body: 'nope' });
    }
    return makeResponse({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>bad</html>' });
  };

  try {
    // 1. 200 OK image (public) + req.close must NOT abort
    const { req, res } = createMockReqRes({ method: 'GET', query: { url: 'https://1.1.1.1/ok.jpg' } });
    const p = imgHandler(req, res);
    req.emit('close');
    await p;
    assert.equal(res.statusCode, 200);
    assert.equal(res.getText(), 'FAKEJPEGDATA');
    assert.match(res.getHeader('cache-control'), /^public,/);
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff');
    assert.equal(res.getHeader('content-security-policy'), "default-src 'none'; sandbox");

    // 2. 206 Partial Content MUST NOT be public immutable
    const { req: reqR, res: resR } = createMockReqRes({
      method: 'GET',
      headers: { range: 'bytes=0-9' },
      query: { url: 'https://1.1.1.1/range.mp4' },
    });
    await imgHandler(reqR, resR);
    assert.equal(resR.statusCode, 206);
    assert.equal(resR.getHeader('cache-control'), 'private, max-age=3600');
    assert.equal(resR.getHeader('vary'), 'Range');
    assert.equal(resR.getText(), '0123456789');

    // 3. 404 image MUST return 404 with Cache-Control: no-store
    const { req: req404, res: res404 } = createMockReqRes({ method: 'GET', query: { url: 'https://1.1.1.1/notfound.jpg' } });
    await imgHandler(req404, res404);
    assert.equal(res404.statusCode, 404);
    assert.equal(res404.getHeader('cache-control'), 'no-store');

    // 4. HTML content-type rejected with 415 and no-store
    const { req: reqHtml, res: resHtml } = createMockReqRes({ method: 'GET', query: { url: 'https://1.1.1.1/page' } });
    await imgHandler(reqHtml, resHtml);
    assert.equal(resHtml.statusCode, 415);
    assert.equal(resHtml.getHeader('cache-control'), 'no-store');

    // 5. With ACCESS_KEY set, 200 image MUST use private cache
    process.env.ACCESS_KEY = 'secret-test-key';
    try {
      const { req: reqK, res: resK } = createMockReqRes({
        method: 'GET',
        query: { url: 'https://1.1.1.1/ok.jpg', k: 'secret-test-key' },
      });
      await imgHandler(reqK, resK);
      assert.equal(resK.statusCode, 200);
      assert.match(resK.getHeader('cache-control'), /^private,/);
    } finally {
      delete process.env.ACCESS_KEY;
    }
  } finally {
    global.fetch = origFetch;
  }
});

test('api/img POST supports same-site cookie auth, strips cookie on cross-site redirect, enforces no-store private, and allows HLS/binary streams', async () => {
  const origFetch = global.fetch;
  const calls = [];
  global.fetch = async (urlObj, opts) => {
    const u = String(urlObj);
    calls.push({ url: u, headers: opts.headers, method: opts.method });
    if (u === 'https://1.1.1.1/attachments/secret.99/') {
      return makeResponse({
        status: 200,
        headers: { 'content-type': 'image/webp' },
        body: Buffer.from('SECRETWEBP'),
      });
    }
    if (u === 'https://1.1.1.1/redir-cdn') {
      return makeResponse({ status: 302, headers: { location: 'https://8.8.8.8/media.bin' } });
    }
    if (u === 'https://8.8.8.8/media.bin') {
      return makeResponse({
        status: 200,
        headers: { 'content-type': 'binary/octet-stream' },
        body: Buffer.from('BINMEDIA'),
      });
    }
    if (u === 'https://1.1.1.1/live.m3u8') {
      return makeResponse({
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        body: '#EXTM3U\n',
      });
    }
    return makeResponse({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>login</html>' });
  };

  try {
    // 1. Same-site POST forwards cookie + custom UA and sets Cache-Control: no-store, private
    const { req, res } = createMockReqRes({
      method: 'POST',
      body: {
        url: 'https://1.1.1.1/attachments/secret.99/',
        ref: 'https://1.1.1.1/',
        cookie: 'xf_user=42%2Ctok; xf_session=abc',
        ua: 'CustomTestUA/1.0',
      },
    });
    const p = imgHandler(req, res);
    req.emit('close');
    await p;
    assert.equal(res.statusCode, 200);
    assert.equal(res.getText(), 'SECRETWEBP');
    assert.equal(res.getHeader('cache-control'), 'no-store, private');
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.cookie, 'xf_user=42%2Ctok; xf_session=abc');
    assert.equal(calls[0].headers['user-agent'], 'CustomTestUA/1.0');

    // 2. Cross-site redirect MUST strip cookie while still allowing binary/octet-stream
    calls.length = 0;
    const { req: reqR, res: resR } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/redir-cdn', cookie: 'xf_user=secret' },
    });
    await imgHandler(reqR, resR);
    assert.equal(resR.statusCode, 200);
    assert.equal(resR.getText(), 'BINMEDIA');
    assert.equal(resR.getHeader('cache-control'), 'no-store, private');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.cookie, 'xf_user=secret');
    assert.equal(calls[1].headers.cookie, undefined, 'Cookie MUST be stripped on cross-site redirect');

    // 3. HLS m3u8 playlist allowed
    const { req: reqHls, res: resHls } = createMockReqRes({
      method: 'GET',
      query: { url: 'https://1.1.1.1/live.m3u8' },
    });
    await imgHandler(reqHls, resHls);
    assert.equal(resHls.statusCode, 200);
    assert.equal(resHls.getText(), '#EXTM3U\n');

    // 4. POST returning HTML (e.g. login wall) rejected with 415 and no-store
    const { req: reqLogin, res: resLogin } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/login-wall', cookie: 'xf_user=expired' },
    });
    await imgHandler(reqLogin, resLogin);
    assert.equal(resLogin.statusCode, 415);
    assert.equal(resLogin.getHeader('cache-control'), 'no-store');

    // 5. Invalid JSON payload rejected with 400
    const { req: reqBad, res: resBad } = createMockReqRes({
      method: 'POST',
      body: '{not-json',
    });
    await imgHandler(reqBad, resBad);
    assert.equal(resBad.statusCode, 400);

    // 6. POST respects ACCESS_KEY via x-key header
    process.env.ACCESS_KEY = 'post-secret';
    try {
      const { req: reqNoKey, res: resNoKey } = createMockReqRes({
        method: 'POST',
        body: { url: 'https://1.1.1.1/attachments/secret.99/' },
      });
      await imgHandler(reqNoKey, resNoKey);
      assert.equal(resNoKey.statusCode, 401);

      const { req: reqKey, res: resKey } = createMockReqRes({
        method: 'POST',
        headers: { 'x-key': 'post-secret' },
        body: { url: 'https://1.1.1.1/attachments/secret.99/', cookie: 'xf_user=1' },
      });
      await imgHandler(reqKey, resKey);
      assert.equal(resKey.statusCode, 200);
      assert.equal(resKey.getHeader('cache-control'), 'no-store, private');
    } finally {
      delete process.env.ACCESS_KEY;
    }
  } finally {
    global.fetch = origFetch;
  }
});

// ══════════ 4. TEST api/forum.js (CommonJS, no cheerio) ══════════

test('api/forum parses nested XenForo 2 HTML accurately without cheerio and validates inputs', async () => {
  const sampleHtml = `
    <div class="p-body-main">
      <div class="structItem structItem--thread is-sticky" data-author="AdminXam">
        <div class="structItem-cell structItem-cell--main">
          <div class="structItem-title">
            <a href="/r/chuyen-tro-linh-tinh.19/?prefix_id=3" class="labelLink"><span class="label label--red">Thông báo</span></a>
            <a href="/threads/noi-quy-dien-dan.100/">Nội quy &amp; hướng dẫn &#39;2026&#39;</a>
          </div>
          <div class="structItem-minor"><a class="username">AdminXam</a></div>
          <i class="structItem-status--image"></i>
        </div>
        <div class="structItem-cell structItem-cell--meta">
          <dl><dt>Replies</dt><dd>128</dd></dl>
          <dl><dt>Views</dt><dd>14K</dd></dl>
        </div>
        <div class="structItem-cell structItem-cell--latest">
          <time datetime="2026-12-08T10:00:00+0700">Hôm nay</time>
        </div>
      </div>
      <div class="structItem structItem--thread">
        <div class="structItem-cell structItem-cell--main">
          <div class="structItem-title">
            <a href="/threads/chia-se-kinh-nghiem.205/">Chia sẻ kinh nghiệm</a>
          </div>
          <div class="structItem-minor"><span class="username">MemThuong</span></div>
        </div>
        <div class="structItem-cell structItem-cell--meta">
          <dl><dd>5</dd></dl>
          <dl><dd>90</dd></dl>
        </div>
        <div class="structItem-cell structItem-cell--latest">
          <time>10 phút trước</time>
        </div>
      </div>
      <ul class="pageNav-main">
        <li class="pageNav-page"><a href="/r/chuyen-tro-linh-tinh.19/">1</a></li>
        <li class="pageNav-page"><a href="/r/chuyen-tro-linh-tinh.19/page-42">42</a></li>
      </ul>
    </div>
  `;

  const parsed = forumHandler._parseForumHtml(sampleHtml, 'https://xamvn.work');
  assert.equal(parsed.totalPages, 42);
  assert.equal(parsed.threads.length, 2);

  assert.deepEqual(parsed.threads[0], {
    id: 'noi-quy-dien-dan.100',
    url: 'https://xamvn.work/threads/noi-quy-dien-dan.100/',
    title: "Nội quy & hướng dẫn '2026'",
    prefix: 'Thông báo',
    author: 'AdminXam',
    replies: '128',
    views: '14K',
    lastPostTime: '2026-12-08T10:00:00+0700',
    isSticky: true,
    hasImage: true,
  });

  assert.equal(parsed.threads[1].id, 'chia-se-kinh-nghiem.205');
  assert.equal(parsed.threads[1].author, 'MemThuong');
  assert.equal(parsed.threads[1].prefix, null);
  assert.equal(parsed.threads[1].isSticky, false);
  assert.equal(parsed.threads[1].lastPostTime, '10 phút trước');

  // Test HTTP handler validations & mocked execution
  const { req: badIdReq, res: badIdRes } = createMockReqRes({
    method: 'GET',
    query: { forumId: '../../etc/passwd' },
  });
  await forumHandler(badIdReq, badIdRes);
  assert.equal(badIdRes.statusCode, 400);

  const { req: ssrfReq, res: ssrfRes } = createMockReqRes({
    method: 'GET',
    query: { forumId: 'chuyen-tro-linh-tinh.19', domain: 'http://127.0.0.1' },
  });
  await forumHandler(ssrfReq, ssrfRes);
  assert.equal(ssrfRes.statusCode, 403);

  const origFetch = global.fetch;
  global.fetch = async () => makeResponse({ status: 200, body: sampleHtml });
  try {
    const { req, res } = createMockReqRes({
      method: 'GET',
      query: { forumId: 'chuyen-tro-linh-tinh.19', page: '2', domain: 'https://1.1.1.1' },
    });
    await forumHandler(req, res);
    assert.equal(res.statusCode, 200);
    const out = res.getJson();
    assert.equal(out.currentPage, 2);
    assert.equal(out.totalPages, 42);
    assert.equal(out.threads.length, 2);
  } finally {
    global.fetch = origFetch;
  }

  // Hỗ trợ thêm cấu trúc link bài viết /r/<slug>.<id>/ của xamvn.com
  const xamComHtml = `
    <div class="structItem structItem--thread" data-author="Xammer1">
      <div class="structItem-title">
        <a href="/box/tro-chuyen-linh-tinhtm.17/?prefix_id=5" class="labelLink"><span class="label">Tin tức</span></a>
        <a href="/r/bai-viet-tren-xamvn-com.2679978/">Bài viết trên Xamvn.com</a>
      </div>
      <div class="structItem-cell--meta"><dl><dd>33</dd></dl><dl><dd>2.1K</dd></dl></div>
    </div>
  `;
  const parsedCom = forumHandler._parseForumHtml(xamComHtml, 'https://xamvn.com');
  assert.equal(parsedCom.threads.length, 1);
  assert.equal(parsedCom.threads[0].id, 'bai-viet-tren-xamvn-com.2679978');
  assert.equal(parsedCom.threads[0].url, 'https://xamvn.com/r/bai-viet-tren-xamvn-com.2679978/');
  assert.equal(parsedCom.threads[0].prefix, 'Tin tức');
});

// ══════════ 5. TEST api/resolve-domain.js ══════════

test('api/resolve-domain verifies XenForo HTML, rejects parked domains, follows redirects, and discovers new TLDs', async () => {
  const resolveHandler = require('../api/resolve-domain');

  // 1. Phân loại HTML chuẩn xác
  const xamComRes = resolveHandler._classifyForumHtml(
    '<html><head><title>© XAMVN.COM</title><link rel="canonical" href="https://xamvn.com/"></head><body data-template="forum_list"><div class="p-body-main" data-xf-init="x"><a href="/box/tro-chuyen.17/">Box</a><a href="/r/test-post.2679978/">Thread</a></div></body></html>',
    200,
    'https://xamvn.com/',
  );
  assert.equal(xamComRes.status, 'ok');
  assert.equal(xamComRes.threadRoute, '/r/');
  assert.equal(xamComRes.forumRoute, '/box/');
  assert.equal(xamComRes.canonicalOrigin, 'https://xamvn.com');

  const xamHelpRes = resolveHandler._classifyForumHtml(
    '<html><head><title>Xamvn - Cộng Đồng Xe Ôm</title></head><body><div class="p-body-main" data-csrf="tok"><a href="/forums/2/">Box</a><a href="/threads/88881/">Thread</a></div></body></html>',
    200,
    'https://xamvn.help/',
  );
  assert.equal(xamHelpRes.status, 'ok');
  assert.equal(xamHelpRes.threadRoute, '/threads/');
  assert.equal(xamHelpRes.forumRoute, '/forums/');

  const parkedRes = resolveHandler._classifyForumHtml(
    '<html><head><title>Domain for sale</title></head><body>Buy this domain today!</body></html>',
    200,
    'https://1.1.1.1/',
  );
  assert.equal(parkedRes.status, 'parked');

  const cfRes = resolveHandler._classifyForumHtml(
    '<html><head><title>Just a moment...</title></head><body>cf-chl</body></html>',
    403,
    'https://1.1.1.1/',
  );
  assert.equal(cfRes.status, 'cf');

  // 2. Trích xuất tên miền mới từ kết quả tìm kiếm (cả raw lẫn percent-encoded)
  const discovered = resolveHandler._extractDiscoveredDomains(
    '<a href="https://xamvn.newtld/threads/123/">A</a><a href="/l/?uddg=https%3A%2F%2Fxamvn.com%2Fr%2F999%2F">B</a>',
    new Set(['https://xamvn.com']),
  );
  assert.deepEqual(discovered, ['https://xamvn.newtld']);

  // 3. Handler chọn domain sống, bỏ qua parked & SSRF, theo dõi redirect 301
  const origFetch = global.fetch;
  global.fetch = async (urlObj) => {
    const u = String(urlObj);
    if (u.startsWith('https://1.1.1.1/')) {
      return makeResponse({ status: 200, body: '<html><title>Parked</title><body>Domain parked</body></html>' });
    }
    if (u.startsWith('https://8.8.8.8/')) {
      return makeResponse({ status: 301, headers: { location: 'https://9.9.9.9/' } });
    }
    if (u.startsWith('https://9.9.9.9/')) {
      return makeResponse({
        status: 200,
        body: '<html><title>Xamvn Live</title><body data-xf-init="a"><div class="p-body-main"><a href="/forums/2/">Box</a><a href="/threads/99/">T</a></div></body></html>',
      });
    }
    return makeResponse({ status: 503, body: 'Down' });
  };

  try {
    const { req, res } = createMockReqRes({
      method: 'GET',
      query: { candidates: 'https://127.0.0.1,https://1.1.1.1,https://8.8.8.8', discover: '0' },
    });
    await resolveHandler(req, res);
    assert.equal(res.statusCode, 200);
    const out = res.getJson();
    assert.equal(out.best, 'https://9.9.9.9');
    assert.equal(out.bestStatus, 'ok');
    const parkedItem = out.results.find((r) => r.input === 'https://1.1.1.1');
    assert.equal(parkedItem.status, 'parked');
    const ssrfItem = out.results.find((r) => r.input === 'https://127.0.0.1');
    assert.equal(ssrfItem.status, 'down');
  } finally {
    global.fetch = origFetch;
  }
});

test('api/proxy forwards valid custom referer and strips invalid referer schemes', async () => {
  const origFetch = global.fetch;
  const seenHeaders = [];
  global.fetch = async (_urlObj, opts) => {
    seenHeaders.push(opts.headers);
    return makeResponse({ status: 200, body: 'ok' });
  };
  try {
    const { req: r1, res: s1 } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/test', referer: 'https://cse.google.com/' },
    });
    await proxyHandler(r1, s1);
    assert.equal(s1.statusCode, 200);
    assert.equal(seenHeaders[0].referer, 'https://cse.google.com/');

    const { req: r2, res: s2 } = createMockReqRes({
      method: 'POST',
      body: { url: 'https://1.1.1.1/test', referer: 'javascript:alert(1)' },
    });
    await proxyHandler(r2, s2);
    assert.equal(s2.statusCode, 200);
    assert.equal(seenHeaders[1].referer, undefined);
  } finally {
    global.fetch = origFetch;
  }
});

test('api/img clamps open-ended video Range to 2MB, sends identity encoding, auto-retries 403/416, and rewrites HLS .m3u8 URIs', async () => {
  // 1. Unit test clampRangeHeader
  assert.deepEqual(imgHandler._clampRangeHeader('bytes=0-'), {
    value: 'bytes=0-2097151',
    raw: 'bytes=0-',
    clamped: true,
  });
  assert.deepEqual(imgHandler._clampRangeHeader('bytes=0-1'), {
    value: 'bytes=0-1',
    raw: 'bytes=0-1',
    clamped: false,
  });
  assert.deepEqual(imgHandler._clampRangeHeader('bytes=0-99999999'), {
    value: 'bytes=0-2097151',
    raw: 'bytes=0-99999999',
    clamped: true,
  });

  // 2. Unit test HLS playlist rewriter (relative segments + EXT-X-KEY URI + sub-playlist)
  const rawM3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
    '#EXTINF:4.0,',
    'seg001.ts',
    'https://cdn.example/video/seg002.ts',
  ].join('\n');
  const rewritten = imgHandler._rewriteHlsPlaylist(rawM3u8, 'https://cdn.example/hls/master.m3u8', 'https://xamvn.help/', 'myk');
  assert.match(rewritten, /URI="\/api\/img\?url=https%3A%2F%2Fcdn\.example%2Fhls%2Fkeys%2Fenc\.key&ref=https%3A%2F%2Fxamvn\.help%2F&k=myk"/);
  assert.match(rewritten, /\n\/api\/img\?url=https%3A%2F%2Fcdn\.example%2Fhls%2Fseg001\.ts&ref=https%3A%2F%2Fxamvn\.help%2F&k=myk\n/);
  assert.match(rewritten, /\n\/api\/img\?url=https%3A%2F%2Fcdn\.example%2Fvideo%2Fseg002\.ts&ref=https%3A%2F%2Fxamvn\.help%2F&k=myk$/);

  const origFetch = global.fetch;
  const seen = [];
  global.fetch = async (urlObj, opts) => {
    const u = String(urlObj);
    seen.push({ url: u, headers: { ...opts.headers } });

    // Open-ended video Range clamped to 2MB + identity encoding
    if (u === 'https://1.1.1.1/movie.mp4') {
      return makeResponse({
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-2097151/10000000' },
        body: Buffer.from('VIDCHUNK'),
      });
    }

    // Quirky server returning 416 on clamped range -> retries with original bytes=0-
    if (u === 'https://1.1.1.1/quirky.mp4') {
      if (opts.headers.range === 'bytes=0-2097151') {
        return makeResponse({ status: 416, headers: { 'content-type': 'text/plain' }, body: 'bad range' });
      }
      return makeResponse({
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-99/100' },
        body: Buffer.from('QUIRKYOK'),
      });
    }

    // External host rejecting foreign Referer with 403 -> automatically retries without Referer
    if (u === 'https://8.8.8.8/hotlink.jpg') {
      if (opts.headers.referer) {
        return makeResponse({ status: 403, headers: { 'content-type': 'text/html' }, body: 'forbidden' });
      }
      return makeResponse({ status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from('HOTLINKOK') });
    }

    // HLS playlist with relative segments served as text/plain -> rewritten via /api/img
    if (u === 'https://1.1.1.1/hls/index.m3u8') {
      return makeResponse({
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: '#EXTM3U\n#EXTINF:5.0,\nchunk1.ts\n',
      });
    }

    return makeResponse({ status: 404, body: 'not found' });
  };

  try {
    // Test A: Video open-ended Range clamped to 2MB + identity encoding + Accept-Ranges ensured
    const { req: reqV, res: resV } = createMockReqRes({
      method: 'GET',
      headers: { range: 'bytes=0-' },
      query: { url: 'https://1.1.1.1/movie.mp4', ref: 'https://1.1.1.1/' },
    });
    await imgHandler(reqV, resV);
    assert.equal(resV.statusCode, 206);
    assert.equal(resV.getHeader('accept-ranges'), 'bytes');
    assert.equal(seen[0].headers.range, 'bytes=0-2097151');
    assert.equal(seen[0].headers['accept-encoding'], 'identity');

    // Test B: 416 retry with original unclamped Range
    seen.length = 0;
    const { req: reqQ, res: resQ } = createMockReqRes({
      method: 'GET',
      headers: { range: 'bytes=0-' },
      query: { url: 'https://1.1.1.1/quirky.mp4' },
    });
    await imgHandler(reqQ, resQ);
    assert.equal(resQ.statusCode, 206);
    assert.equal(resQ.getText(), 'QUIRKYOK');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headers.range, 'bytes=0-2097151');
    assert.equal(seen[1].headers.range, 'bytes=0-');

    // Test C: 403 hotlink auto-retry strips foreign Referer
    seen.length = 0;
    const { req: reqH, res: resH } = createMockReqRes({
      method: 'GET',
      query: { url: 'https://8.8.8.8/hotlink.jpg', ref: 'https://xamvn.help/' },
    });
    await imgHandler(reqH, resH);
    assert.equal(resH.statusCode, 200);
    assert.equal(resH.getText(), 'HOTLINKOK');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headers.referer, 'https://xamvn.help/');
    assert.equal(seen[0].headers['sec-fetch-site'], 'cross-site');
    assert.equal(seen[1].headers.referer, undefined);
    assert.equal(seen[1].headers['sec-fetch-site'], 'none');

    // Test D: HLS .m3u8 served as text/plain gets rewritten to proxy relative chunks
    const { req: reqM, res: resM } = createMockReqRes({
      method: 'GET',
      query: { url: 'https://1.1.1.1/hls/index.m3u8', ref: 'https://xamvn.help/' },
    });
    await imgHandler(reqM, resM);
    assert.equal(resM.statusCode, 200);
    assert.match(resM.getHeader('content-type'), /mpegurl/);
    assert.match(resM.getText(), /\/api\/img\?url=https%3A%2F%2F1\.1\.1\.1%2Fhls%2Fchunk1\.ts/);
  } finally {
    global.fetch = origFetch;
  }
});

