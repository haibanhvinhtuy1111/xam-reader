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
const MAX_RANGE_CHUNK = 2 * 1024 * 1024; // 2MB/chunk: dưới ngưỡng 4.5MB Vercel & 6MB base64 Netlify, tua video tức thì
const MAX_HLS_BYTES = 1_500_000;
const SAFE_RANGE_RE = /^bytes=\d*-\d*(,\s*\d*-\d*)*$/i;
const SAFE_MEDIA_CT_RE = /^(image|video|audio)\/|^(?:application|binary)\/octet-stream|^application\/(?:vnd\.apple\.mpegurl|x-mpegurl|mp4|x-mp4|dash\+xml)/i;
const HLS_CT_RE = /^(?:application|audio)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)/i;
const TRANSIENT_STATUS_RE = /^(?:502|503|520|521|522|523|524)$/;

// Các host ảnh/video phổ biến chặn hoặc hạn chế khi nhận Referer lạ từ miền khác
const NO_REFERER_HOSTS_RE = /(?:^|\.)(?:imgur\.com|redd\.it|redditmedia\.com|twimg\.com|giphy\.com|tenor\.com|googleusercontent\.com|ggpht\.com|discordapp\.com|discordapp\.net|catbox\.moe|telegra\.ph|ibb\.co|postimg\.cc|flickr\.com|staticflickr\.com|wikimedia\.org)$/i;

/**
 * Giới hạn kích thước mỗi yêu cầu Range mở rộng (VD: `bytes=0-` -> `bytes=0-2097151`)
 * để video MP4/WebM phát ngay khung hình đầu tiên, tua mượt và không vượt giới hạn payload serverless.
 */
function clampRangeHeader(rawRange, maxChunk = MAX_RANGE_CHUNK) {
  if (typeof rawRange !== 'string') return { value: '', raw: '', clamped: false };
  const trimmed = rawRange.trim();
  if (!trimmed || !SAFE_RANGE_RE.test(trimmed)) return { value: '', raw: '', clamped: false };

  const single = trimmed.match(/^bytes=(\d+)-(\d*)$/i);
  if (!single) return { value: trimmed, raw: trimmed, clamped: false };

  const start = Number(single[1]);
  if (!Number.isSafeInteger(start) || start < 0) return { value: '', raw: '', clamped: false };

  const hasEnd = single[2] !== '';
  const end = hasEnd ? Number(single[2]) : -1;
  if (hasEnd && (!Number.isSafeInteger(end) || end < start)) {
    return { value: trimmed, raw: trimmed, clamped: false };
  }

  if (!hasEnd || (end - start + 1) > maxChunk) {
    const cappedEnd = start + maxChunk - 1;
    return { value: `bytes=${start}-${cappedEnd}`, raw: trimmed, clamped: true };
  }

  return { value: trimmed, raw: trimmed, clamped: false };
}

/**
 * Viết lại các đường dẫn segment/sub-playlist/key trong file HLS (.m3u8) đi qua /api/img
 * để video HLS phát được qua proxy thay vì bị 404 do URI tương đối.
 */
function rewriteHlsPlaylist(text, baseUrl, refHref, key = '') {
  const buildProxyPath = (rawUri) => {
    const s = String(rawUri || '').trim();
    if (!s || s.startsWith('/api/img?')) return s;
    let abs;
    try {
      const u = new URL(s, baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
      abs = u.href;
    } catch {
      return s;
    }
    const qs = new URLSearchParams({ url: abs });
    if (refHref) qs.set('ref', refHref);
    if (key) qs.set('k', key);
    return `/api/img?${qs.toString()}`;
  };

  return String(text || '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri) => `URI="${buildProxyPath(uri)}"`);
      }
      return buildProxyPath(trimmed);
    })
    .join('\n');
}

async function readTextBounded(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new HttpError(413, 'Playlist HLS quá lớn');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new HttpError(413, 'Playlist HLS quá lớn');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * GET / HEAD /api/img?url=...&ref=https://domain/&k=KEY
 * POST /api/img  { url, ref?, cookie?, ua? } (dành cho đính kèm yêu cầu cookie phiên, không lộ cookie trên URL/cache)
 * Tải ảnh/video/audio kèm TLS fingerprint giả lập trình duyệt, chia nhỏ Range 2MB cho video,
 * tự động sửa Referer/retry khi 403/5xx, hỗ trợ HLS (.m3u8), bảo vệ SSRF & Cache CDN an toàn.
 */
async function handler(req, res) {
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

  // Giới hạn thời gian nhận header (15s) để nguồn chết trả lỗi nhanh; khi bắt đầu stream sẽ hủy timer
  const guard = createAbortGuard(res, 15000);

  try {
    let cur = String(url || '').trim();
    if (!cur) throw new HttpError(400, 'Thiếu tham số url');

    const rangeInfo = clampRangeHeader(req.headers && req.headers.range);
    let initialHost = '';
    let finalUrl = null;
    let finalRefHref = '';
    let r = null;

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const u = await assertPublic(cur);
      finalUrl = u;
      if (hop === 0) initialHost = u.hostname;
      const isSameSite = sameSiteHost(initialHost, u.hostname);

      const refHref = safeReferer(ref, u.origin + '/');
      finalRefHref = refHref;
      let refHost = u.hostname;
      try { refHost = new URL(refHref).hostname; } catch {}
      const isSameSiteAsRef = sameSiteHost(refHost, u.hostname);

      const isVideoLike = Boolean(rangeInfo.value)
        || /\.(?:mp4|m4v|webm|m3u8|m4s|ts|mov)(?:[?#]|$)/i.test(u.pathname)
        || /\/data\/video\//i.test(u.pathname);

      const preferNoRef = !isSameSiteAsRef && NO_REFERER_HOSTS_RE.test(u.hostname);
      const initReferer = preferNoRef ? '' : refHref;
      const initSecSite = preferNoRef ? 'none' : (isSameSiteAsRef ? 'same-origin' : 'cross-site');

      const doFetch = (sendReferer, sendSecSite, sendRange) => tlsFetch(u, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headerSpec: {
          kind: 'media',
          customUa,
          fallbackUa: UA,
          referer: sendReferer,
          secFetchDest: isVideoLike ? 'video' : 'image',
          secFetchMode: 'no-cors',
          secFetchSite: sendSecSite,
          // Chỉ gửi cookie trên POST và trong phạm vi same-site để không rò rỉ khi redirect sang miền ngoài
          cookie: (rawCookie && isSameSite) ? rawCookie : '',
          range: sendRange,
        },
        redirect: 'manual',
        signal: guard.signal,
      });

      try {
        r = await doFetch(initReferer, initSecSite, rangeInfo.value);
      } catch (fetchErr) {
        if (guard.signal.aborted) throw fetchErr;
        // Thử lại 1 lần nhanh khi đứt kết nối/TLS thoáng qua
        r = await doFetch(initReferer, initSecSite, rangeInfo.value);
      }

      // Một số server không đúng chuẩn RFC 9110 trả 416 khi Range end vượt kích thước file -> thử lại bằng Range gốc
      if (r.status === 416 && rangeInfo.clamped && !guard.signal.aborted) {
        try { await r.body?.cancel(); } catch {}
        r = await doFetch(initReferer, initSecSite, rangeInfo.raw);
      }

      // Tự động xử lý 403 hotlink trên host ngoài: bỏ Referer lạ (hoặc dùng origin đích nếu ban đầu không gửi Referer)
      if (r.status === 403 && !isSameSiteAsRef && !guard.signal.aborted) {
        try { await r.body?.cancel(); } catch {}
        r = initReferer
          ? await doFetch('', 'none', rangeInfo.value)
          : await doFetch(u.origin + '/', 'same-origin', rangeInfo.value);
      }

      // Thử lại 1 lần khi upstream trả lỗi 5xx thoáng qua (Cloudflare 520-524 / 502 / 503)
      if (TRANSIENT_STATUS_RE.test(String(r.status)) && !guard.signal.aborted) {
        try { await r.body?.cancel(); } catch {}
        await new Promise((resolve) => setTimeout(resolve, 180));
        if (!guard.signal.aborted) {
          r = await doFetch(initReferer, initSecSite, rangeInfo.value);
        }
      }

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
    const isHlsPath = Boolean(finalUrl && /\.m3u8(?:[?#]|$)/i.test(finalUrl.pathname));
    const isHlsCandidate = HLS_CT_RE.test(ct) || (isHlsPath && /^text\/plain/i.test(ct));

    if (!SAFE_MEDIA_CT_RE.test(ct) && !isHlsCandidate) {
      try { await r.body?.cancel(); } catch {}
      res.setHeader('Cache-Control', 'no-store');
      return res.status(415).end('Định dạng không được hỗ trợ');
    }

    // Xử lý đặc biệt cho HLS playlist (.m3u8): viết lại URI tương đối đi qua /api/img để phát được qua proxy
    if (isHlsCandidate && req.method === 'GET' && r.body) {
      const playlistText = await readTextBounded(r, MAX_HLS_BYTES);
      if (!/^\s*#EXTM3U/i.test(playlistText)) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(415).end('Định dạng không được hỗ trợ');
      }
      const rewritten = rewriteHlsPlaylist(
        playlistText,
        finalUrl.href,
        finalRefHref,
        typeof q.k === 'string' ? q.k : '',
      );
      res.status(r.status);
      res.setHeader('content-type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', process.env.ACCESS_KEY ? 'private, max-age=60' : 'public, max-age=60, s-maxage=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.end(rewritten);
    }

    res.status(r.status);
    const pass = ['content-type', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'content-disposition'];
    if (!r.headers.get('content-encoding')) pass.push('content-length');
    for (const h of pass) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (r.status === 206 && !r.headers.get('accept-ranges')) {
      res.setHeader('accept-ranges', 'bytes');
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
}

handler._clampRangeHeader = clampRangeHeader;
handler._rewriteHlsPlaylist = rewriteHlsPlaylist;

module.exports = handler;
