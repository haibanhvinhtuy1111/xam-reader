'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http2 = require('node:http2');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const tlsMod = require('../api/_tls');

function createTempSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-tls-test-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '1', '-nodes',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'pipe' },
  );
  return {
    dir,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('api/_tls validates browser profiles, proxy URLs, and TLS_IMPERSONATE flag safely', () => {
  const prevBrowser = process.env.TLS_BROWSER;
  const prevEnable = process.env.TLS_IMPERSONATE;
  const prevProxy = process.env.UPSTREAM_PROXY_URL;
  try {
    delete process.env.TLS_BROWSER;
    delete process.env.TLS_IMPERSONATE;
    delete process.env.UPSTREAM_PROXY_URL;

    assert.equal(tlsMod.resolveBrowserProfile(), 'chrome');
    assert.equal(tlsMod.resolveBrowserProfile('ios18'), 'ios18');
    assert.equal(tlsMod.resolveBrowserProfile('FIREFOX'), 'firefox');
    assert.equal(tlsMod.resolveBrowserProfile('chrome131'), 'chrome131');
    assert.equal(tlsMod.resolveBrowserProfile('unknown-browser'), 'chrome');

    assert.equal(tlsMod.isTlsImpersonateEnabled(), true);
    process.env.TLS_IMPERSONATE = '0';
    assert.equal(tlsMod.isTlsImpersonateEnabled(), false);
    assert.equal(tlsMod.getTlsInfo().engine, 'native');
    process.env.TLS_IMPERSONATE = 'false';
    assert.equal(tlsMod.isTlsImpersonateEnabled(), false);
    process.env.TLS_IMPERSONATE = '1';
    assert.equal(tlsMod.isTlsImpersonateEnabled(), true);

    assert.equal(tlsMod.resolveUpstreamProxy('http://proxy.example:8080'), 'http://proxy.example:8080/');
    assert.equal(tlsMod.resolveUpstreamProxy('socks5://1.2.3.4:1080'), 'socks5://1.2.3.4:1080');
    assert.equal(tlsMod.resolveUpstreamProxy('file:///etc/passwd'), undefined);
    assert.equal(tlsMod.resolveUpstreamProxy('not a url'), undefined);
  } finally {
    if (prevBrowser === undefined) delete process.env.TLS_BROWSER;
    else process.env.TLS_BROWSER = prevBrowser;
    if (prevEnable === undefined) delete process.env.TLS_IMPERSONATE;
    else process.env.TLS_IMPERSONATE = prevEnable;
    if (prevProxy === undefined) delete process.env.UPSTREAM_PROXY_URL;
    else process.env.UPSTREAM_PROXY_URL = prevProxy;
    tlsMod._resetTlsClient();
  }
});

test('api/_tls aligns Client Hints with custom UA and strips navigation headers on media/script requests', () => {
  // 1. Desktop Chrome 131 UA -> syncs sec-ch-ua version & platform
  const chromeDesktop = tlsMod.buildBrowserHeaders({
    kind: 'document',
    profile: 'chrome',
    forImpit: true,
    customUa: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    secFetchSite: 'none',
  });
  assert.match(chromeDesktop['sec-ch-ua'], /"Google Chrome";v="131"/);
  assert.equal(chromeDesktop['sec-ch-ua-mobile'], '?0');
  assert.equal(chromeDesktop['sec-ch-ua-platform'], '"Windows"');

  // 2. Android Mobile Chrome UA -> mobile ?1 + Android platform
  const androidHints = tlsMod.buildClientHintsForUa(
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',
  );
  assert.equal(androidHints['sec-ch-ua-mobile'], '?1');
  assert.equal(androidHints['sec-ch-ua-platform'], '"Android"');
  assert.match(androidHints['sec-ch-ua'], /v="136"/);

  // 3. Custom Safari iPhone UA on Chrome TLS profile -> clears Chrome sec-ch-ua* so hints never conflict
  const safariOnChrome = tlsMod.buildBrowserHeaders({
    kind: 'document',
    profile: 'chrome',
    forImpit: true,
    customUa: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  assert.equal(safariOnChrome['sec-ch-ua'], '');
  assert.equal(safariOnChrome['sec-ch-ua-mobile'], '');
  assert.equal(safariOnChrome['sec-ch-ua-platform'], '');

  // 4. Default document request for impit omits user-agent so impit uses its TLS-matched UA
  const defaultDoc = tlsMod.buildBrowserHeaders({ kind: 'document', profile: 'chrome', forImpit: true });
  assert.equal(defaultDoc['user-agent'], undefined);

  // 5. Media request strips upgrade-insecure-requests & sec-fetch-user in impit, omits them cleanly in native mode
  const mediaImpit = tlsMod.buildBrowserHeaders({ kind: 'media', profile: 'chrome', forImpit: true, range: 'bytes=0-99' });
  assert.equal(mediaImpit['sec-fetch-dest'], 'video');
  assert.equal(mediaImpit['sec-fetch-user'], '');
  assert.equal(mediaImpit['upgrade-insecure-requests'], '');

  const mediaNative = tlsMod.buildBrowserHeaders({ kind: 'media', profile: 'chrome', forImpit: false });
  assert.equal(mediaNative['sec-fetch-dest'], 'image');
  assert.equal(mediaNative['sec-fetch-user'], undefined);
  assert.equal(mediaNative['upgrade-insecure-requests'], undefined);
  assert.ok(mediaNative['user-agent']);
});

test('api/_tls reuses a single low-RAM Impit instance and negotiates real TLS 1.3 + HTTP/2 browser fingerprint', async () => {
  tlsMod._resetTlsClient();
  const info = tlsMod.getTlsInfo();
  assert.equal(info.engine, 'impit', 'Expected impit native Rust TLS engine to be active');
  assert.equal(info.profile, 'chrome');

  // Singleton reuse check (không tạo mới client mỗi request để tiết kiệm RAM)
  const c1 = tlsMod.getTlsClient({ browser: 'chrome' });
  const c2 = tlsMod.getTlsClient({ browser: 'chrome' });
  assert.ok(c1);
  assert.strictEqual(c1, c2);

  const certBundle = createTempSelfSignedCert();
  const tlsSnapshots = [];
  const h2Requests = [];
  const activeSessions = new Set();

  const server = http2.createSecureServer({ key: certBundle.key, cert: certBundle.cert, allowHTTP1: true });
  server.on('session', (sess) => {
    activeSessions.add(sess);
    sess.on('close', () => activeSessions.delete(sess));
  });
  server.on('secureConnection', (sock) => {
    tlsSnapshots.push({
      alpn: sock.alpnProtocol,
      protocol: sock.getProtocol(),
      cipher: sock.getCipher()?.name,
    });
  });
  server.on('stream', (stream, headers) => {
    const reqPath = headers[':path'];
    h2Requests.push({
      path: reqPath,
      keys: Object.keys(headers),
      headers: { ...headers },
    });

    if (reqPath === '/redirect') {
      stream.respond({
        ':status': 302,
        location: '/target',
        'set-cookie': ['xf_session=s1; Path=/', 'xf_csrf=c2; Path=/; HttpOnly'],
      });
      stream.end();
      return;
    }

    if (reqPath === '/slow') {
      const t = setTimeout(() => {
        if (!stream.closed) {
          stream.respond({ ':status': 200 });
          stream.end('too-late');
        }
      }, 4000);
      stream.on('close', () => clearTimeout(t));
      return;
    }

    if (reqPath === '/img.jpg') {
      stream.respond({ ':status': 200, 'content-type': 'image/jpeg' });
      stream.end(Buffer.from('IMPITJPEGSTREAM'));
      return;
    }

    stream.respond({ ':status': 200, 'content-type': 'text/html; charset=utf-8' });
    stream.end('<html>ok-h2</html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `https://127.0.0.1:${port}`;

  try {
    // 1. Default Chrome profile over HTTPS -> verifies TLSv1.3 + HTTP/2 + Chrome pseudo-header order & headers
    const rDoc = await tlsMod.tlsFetch(`${base}/doc`, {
      headerSpec: { kind: 'document', secFetchSite: 'none' },
      redirect: 'manual',
      _forceImpit: true,
      _ignoreTlsErrors: true,
    });
    assert.equal(rDoc.status, 200);
    assert.equal(await rDoc.text(), '<html>ok-h2</html>');

    assert.ok(tlsSnapshots.length >= 1);
    assert.equal(tlsSnapshots[0].alpn, 'h2');
    assert.equal(tlsSnapshots[0].protocol, 'TLSv1.3');

    const docReq = h2Requests.find((x) => x.path === '/doc');
    assert.deepEqual(docReq.keys.slice(0, 4), [':method', ':authority', ':scheme', ':path']);
    assert.match(docReq.headers['user-agent'], /Chrome\//);
    assert.match(docReq.headers['sec-ch-ua'], /Google Chrome/);
    assert.match(docReq.headers['accept-encoding'], /\bbr\b/);
    assert.equal(docReq.headers['accept-language'], 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7');

    // 2. Custom Chrome/131 UA -> syncs sec-ch-ua to 131 on wire
    const r131 = await tlsMod.tlsFetch(`${base}/c131`, {
      headerSpec: {
        kind: 'document',
        customUa: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        secFetchSite: 'none',
      },
      redirect: 'manual',
      _forceImpit: true,
      _ignoreTlsErrors: true,
    });
    await r131.text();
    const c131Req = h2Requests.find((x) => x.path === '/c131');
    assert.match(c131Req.headers['sec-ch-ua'], /v="131"/);

    // 3. Custom Safari UA -> strips Chrome sec-ch-ua* completely on wire
    const rSaf = await tlsMod.tlsFetch(`${base}/saf`, {
      headerSpec: {
        kind: 'document',
        customUa: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        secFetchSite: 'none',
      },
      redirect: 'manual',
      _forceImpit: true,
      _ignoreTlsErrors: true,
    });
    await rSaf.text();
    const safReq = h2Requests.find((x) => x.path === '/saf');
    assert.equal(safReq.headers['sec-ch-ua'], undefined);
    assert.equal(safReq.headers['sec-ch-ua-mobile'], undefined);
    assert.equal(safReq.headers['sec-ch-ua-platform'], undefined);

    // 4. Manual redirect preserves 302 + multi-value Set-Cookie
    const rRedir = await tlsMod.tlsFetch(`${base}/redirect`, {
      headerSpec: { kind: 'document', secFetchSite: 'same-origin' },
      redirect: 'manual',
      _forceImpit: true,
      _ignoreTlsErrors: true,
    });
    assert.equal(rRedir.status, 302);
    assert.equal(rRedir.headers.get('location'), '/target');
    assert.equal(rRedir.headers.getSetCookie().length, 2);
    try { await rRedir.body?.cancel(); } catch {}

    // 5. Media request streams cleanly via Readable.fromWeb and removes navigation headers
    const rImg = await tlsMod.tlsFetch(`${base}/img.jpg`, {
      headerSpec: { kind: 'media', secFetchSite: 'same-origin', referer: `${base}/` },
      redirect: 'manual',
      _forceImpit: true,
      _ignoreTlsErrors: true,
    });
    const chunks = [];
    for await (const ch of Readable.fromWeb(rImg.body)) chunks.push(ch);
    assert.equal(Buffer.concat(chunks).toString(), 'IMPITJPEGSTREAM');
    const imgReq = h2Requests.find((x) => x.path === '/img.jpg');
    assert.equal(imgReq.headers['sec-fetch-dest'], 'image');
    assert.equal(imgReq.headers['upgrade-insecure-requests'], undefined);
    assert.equal(imgReq.headers['sec-fetch-user'], undefined);

    // 6. AbortSignal aborts slow upstream request cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('Timeout')), 40);
    await assert.rejects(
      () => tlsMod.tlsFetch(`${base}/slow`, {
        headerSpec: { kind: 'document' },
        signal: ac.signal,
        _forceImpit: true,
        _ignoreTlsErrors: true,
      }),
      /Timeout/,
    );
  } finally {
    tlsMod._resetTlsClient();
    for (const sess of activeSessions) {
      try { sess.destroy(); } catch {}
    }
    server.close();
    certBundle.cleanup();
  }
});
