const { Readable } = require('stream');
const {
  UA,
  HttpError,
  assertPublic,
  authorized,
  safeReferer,
  sanitizeHeaderValue,
  sameSiteHost,
  createAbortGuard,
  tlsFetch,
  getTlsInfo,
} = require('./_lib');

const MAX_HOPS = 5;
const SAFE_RANGE_RE = /^bytes=\d*-\d*(,\s*\d*-\d*)*$/i;
const SAFE_MEDIA_CT_RE = /^(image|video|audio)\/|^(?:application|binary)\/octet-stream|^application\/(?:vnd\.apple\.mpegurl|x-mpegurl)/i;

/**
 * GET / HEAD /api/img?url=...&ref=https://domain/&k=KEY
 * POST /api/img  { url, ref?, cookie?, ua? } (dành cho đính kèm yêu cầu cookie phiên, không lộ cookie trên URL/cache)
 * Tải ảnh/video/audio kèm Referer hợp lệ của diễn đàn, hỗ trợ Range, bảo vệ SSRF & Cache an toàn.
 */
module.exports = async (req, res) => {
  res.setHeader('X-TLS-Engine', getTlsInfo().label);

  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).end('Chỉ hỗ trợ GET/HEAD/POST');
  }

  let bodyObj = {};
  if (req.method === 'POST') {
    try {
      bodyObj = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).end('Dữ liệu JSON không hợp lệ');
    }
    if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(400).end('Payload không hợp lệ');
    }
  }

  const q = req.query || {};
  const url = req.method === 'POST' ? bodyObj.url : q.url;
  const ref = req.method === 'POST' ? bodyObj.ref : q.ref;
  const rawCookie = req.method === 'POST' ? sanitizeHeaderValue(bodyObj.cookie || '', 4096) : '';
  const customUa = (req.method === 'POST' && bodyObj.ua) ? sanitizeHeaderValue(bodyObj.ua, 512) : '';
  const providedKey = q.k || (req.headers && req.headers['x-key']);
  if (!authorized(providedKey)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(401).end('Sai khóa truy cập');
  }

  // Vá lỗi req.on('close') trên Node 18+/22+: theo dõi res.on('close') với !res.writableEnded
  const guard = createAbortGuard(res, 25000);

  try {
    let cur = String(url || '').trim();
    if (!cur) throw new HttpError(400, 'Thiếu tham số url');

    let initialHost = '';
    let r = null;
    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const u = await assertPublic(cur);
      if (hop === 0) initialHost = u.hostname;
      const isSameSite = sameSiteHost(initialHost, u.hostname);

      // Chỉ chuyển tiếp header Range đúng chuẩn để Safari/iOS tua video mượt mà
      const reqRange = req.headers && req.headers.range;
      const range = (typeof reqRange === 'string' && SAFE_RANGE_RE.test(reqRange.trim()))
        ? reqRange.trim()
        : '';
      const isVideoLike = Boolean(range) || /\.(?:mp4|webm|m3u8|m4s|ts|mov)(?:[?#]|$)/i.test(u.pathname);

      r = await tlsFetch(u, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headerSpec: {
          kind: 'media',
          customUa,
          fallbackUa: UA,
          referer: safeReferer(ref, u.origin + '/'),
          secFetchDest: isVideoLike ? 'video' : 'image',
          secFetchMode: 'no-cors',
          secFetchSite: isSameSite ? 'same-origin' : 'cross-site',
          // Chỉ gửi cookie trên POST và trong phạm vi same-site để không rò rỉ khi redirect sang miền ngoài
          cookie: (rawCookie && isSameSite) ? rawCookie : '',
          range,
        },
        redirect: 'manual',
        signal: guard.signal,
      });

      const loc = r.headers.get('location');
      if (loc && r.status >= 300 && r.status < 400) {
        try { await r.body?.cancel(); } catch {}
        try { cur = new URL(loc, u).href; } catch { throw new HttpError(502, 'Địa chỉ chuyển hướng không hợp lệ'); }
        r = null;
        continue;
      }
      break;
    }

    guard.clearTimer();
    if (!r) throw new HttpError(502, 'Quá nhiều lần chuyển hướng');

    // Không bao giờ cache lỗi từ server gốc (tránh cache poisoning 404/403/5xx trên CDN)
    if (r.status >= 400) {
      try { await r.body?.cancel(); } catch {}
      res.setHeader('Cache-Control', 'no-store');
      return res.status(r.status).end(`Nguồn ảnh trả về HTTP ${r.status}`);
    }

    const ct = r.headers.get('content-type') || '';
    if (!SAFE_MEDIA_CT_RE.test(ct)) {
      try { await r.body?.cancel(); } catch {}
      res.setHeader('Cache-Control', 'no-store');
      return res.status(415).end('Định dạng không được hỗ trợ');
    }

    res.status(r.status);
    const pass = ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'content-disposition'];
    if (!r.headers.get('content-encoding')) pass.push('content-length');
    for (const h of pass) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }

    // Thiết lập Cache-Control chuẩn theo mã trạng thái, phương thức và trạng thái ACCESS_KEY
    res.setHeader('Vary', 'Range');
    if (req.method === 'POST' || rawCookie) {
      res.setHeader('Cache-Control', 'no-store, private');
    } else if (r.status === 206) {
      // Partial Content (Range) không được cache công khai immutable trên CDN
      res.setHeader('Cache-Control', 'private, max-age=3600');
    } else if (r.status === 200) {
      res.setHeader(
        'Cache-Control',
        process.env.ACCESS_KEY
          ? 'private, max-age=86400'
          : 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400',
      );
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

    if (req.method === 'HEAD' || !r.body) {
      try { await r.body?.cancel(); } catch {}
      return res.end();
    }

    // Đợi luồng stream hoàn tất trước khi thoát hàm serverless để tránh cắt cụt ảnh/video lớn
    const stream = Readable.fromWeb(r.body);
    guard.onClientAbort(() => {
      try { stream.destroy(); } catch {}
    });

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      stream.on('error', () => {
        if (!res.headersSent) res.status(502);
        if (!res.writableEnded) res.end();
        done();
      });
      res.on('finish', done);
      res.on('close', done);
      res.on('error', () => {
        try { stream.destroy(); } catch {}
        done();
      });

      stream.pipe(res);
    });
  } catch (e) {
    if (guard.isClientClosed() || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      res.setHeader('Cache-Control', 'no-store');
      if (guard.isTimedOut() || (e && e.message === 'Timeout')) {
        return res.status(504).end('Hết thời gian chờ khi tải media');
      }
      const status = (e && Number.isInteger(e.statusCode)) ? e.statusCode : 502;
      return res.status(status).end(String((e && e.message) || e || 'Lỗi tải media'));
    }
    if (!res.writableEnded) res.end();
  } finally {
    guard.cleanup();
  }
};
