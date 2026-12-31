const {
  UA,
  HttpError,
  assertPublic,
  authorized,
  sanitizeHeaderValue,
  sameSiteHost,
  getSetCookies,
  parseSetCookie,
  createAbortGuard,
  tlsFetch,
  getTlsInfo,
} = require('./_lib');

const MAX_BODY_BYTES = 4_200_000;
const MAX_HOPS = 6;

const parseCk = (s) => {
  const out = {};
  for (const raw of String(s || '').split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = sanitizeHeaderValue(part.slice(0, i), 128).replace(/[;\s]/g, '');
    const v = sanitizeHeaderValue(part.slice(i + 1), 2048).replace(/;/g, '');
    if (k && v !== '') out[k] = v;
  }
  return out;
};

const serCk = (o) => Object.entries(o).filter(([k, v]) => k && v !== undefined && v !== '').map(([k, v]) => `${k}=${v}`).join('; ');

/** Đọc body response theo luồng với giới hạn byte chặt chẽ để tránh tràn RAM / OOM */
async function readTextLimited(response, maxBytes) {
  const cl = Number(response.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await response.body?.cancel(); } catch {}
    throw new HttpError(413, 'Trang diễn đàn quá nặng (>4MB), máy chủ từ chối trả kết quả');
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new HttpError(413, 'Trang diễn đàn quá nặng (>4MB), máy chủ từ chối trả kết quả');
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
          throw new HttpError(413, 'Trang diễn đàn quá nặng (>4MB), máy chủ từ chối trả kết quả');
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
 * POST /api/proxy  { url, method?, body?, contentType?, cookie?, ua? }
 * -> { status, url (sau redirect), html, cookies (cookie mới server set) }
 */
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Vary', 'X-Key');
  res.setHeader('X-TLS-Engine', getTlsInfo().label);

  if (req.method !== 'POST') return res.status(405).json({ error: 'Chỉ nhận POST' });
  if (!authorized(req.headers['x-key'])) {
    return res.status(401).json({ error: 'Sai hoặc thiếu khóa truy cập (ACCESS_KEY)' });
  }

  // Vá lỗi req.on('close') trên Node 18+/22+: theo dõi res.on('close') với !res.writableEnded
  const guard = createAbortGuard(res, 20000);

  try {
    let b;
    try {
      b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    } catch {
      throw new HttpError(400, 'Dữ liệu JSON không hợp lệ');
    }
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      throw new HttpError(400, 'Payload yêu cầu không hợp lệ');
    }

    let method = String(b.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      throw new HttpError(400, 'Method không hợp lệ (chỉ hỗ trợ GET/POST)');
    }

    let body = method === 'POST' ? String(b.body ?? '') : undefined;
    if (body !== undefined && Buffer.byteLength(body, 'utf8') > 512_000) {
      throw new HttpError(413, 'Nội dung gửi lên quá lớn');
    }

    const jar = parseCk(b.cookie);
    const fresh = {};
    let cur = String(b.url || '').trim();
    if (!cur) throw new HttpError(400, 'Thiếu địa chỉ URL');

    const customUa = b.ua ? sanitizeHeaderValue(b.ua, 512) : '';
    const contentType = sanitizeHeaderValue(b.contentType || 'application/x-www-form-urlencoded', 256) || 'application/x-www-form-urlencoded';
    let customReferer = '';
    if (b.referer) {
      const refRaw = sanitizeHeaderValue(b.referer, 512);
      try {
        const refU = new URL(refRaw);
        if (refU.protocol === 'http:' || refU.protocol === 'https:') customReferer = refU.href;
      } catch {}
    }

    let initialHost = '';
    let prevOrigin = '';

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      const u = await assertPublic(cur);
      if (hop === 0) initialHost = u.hostname;

      const isSameSite = sameSiteHost(initialHost, u.hostname);
      const isSameOriginAsPrev = !prevOrigin || prevOrigin === u.origin;
      const isGoogleCse = u.hostname === 'cse.google.com' || (u.hostname === 'www.google.com' && u.pathname.startsWith('/cse/'));

      const isColdGet = hop === 0 && method === 'GET';
      let referer = '';
      if (isGoogleCse) {
        referer = customReferer || 'https://cse.google.com/';
      } else if (hop === 0 && customReferer) {
        referer = customReferer;
      } else if (!isColdGet) {
        referer = isSameOriginAsPrev ? `${u.origin}/` : (isSameSite ? `${prevOrigin}/` : `${u.origin}/`);
      }

      // Chỉ gửi cookie trong cùng site gốc để tránh rò rỉ phiên đăng nhập khi redirect sang miền ngoài
      const cookie = (isSameSite && Object.keys(jar).length) ? serCk(jar) : '';

      const r = await tlsFetch(u, {
        method,
        headerSpec: {
          kind: isGoogleCse ? 'script' : 'document',
          customUa,
          fallbackUa: UA,
          secFetchSite: isGoogleCse ? 'cross-site' : (isColdGet ? 'none' : (isSameSite ? 'same-origin' : 'cross-site')),
          referer,
          cookie,
          contentType: body !== undefined ? contentType : '',
          origin: body !== undefined ? u.origin : '',
        },
        body,
        redirect: 'manual',
        signal: guard.signal,
      });

      // Chỉ thu nhận Set-Cookie của site gốc và xử lý chuẩn cả trường hợp xóa cookie (Max-Age<=0 / Expires quá khứ / deleted)
      if (isSameSite) {
        for (const sc of getSetCookies(r.headers)) {
          const parsed = parseSetCookie(sc);
          if (!parsed) continue;
          if (parsed.domain && !sameSiteHost(u.hostname, parsed.domain)) continue;
          if (parsed.deleted) {
            delete jar[parsed.name];
            fresh[parsed.name] = 'deleted';
          } else {
            jar[parsed.name] = parsed.value;
            fresh[parsed.name] = parsed.value;
          }
        }
      }

      const loc = r.headers.get('location');
      if (loc && r.status >= 300 && r.status < 400) {
        try { await r.body?.cancel(); } catch {}
        let nextUrl;
        try { nextUrl = new URL(loc, u).href; } catch { throw new HttpError(502, 'Địa chỉ chuyển hướng không hợp lệ'); }
        prevOrigin = u.origin;
        cur = nextUrl;
        if (r.status !== 307 && r.status !== 308) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }

      const html = await readTextLimited(r, MAX_BODY_BYTES);
      guard.clearTimer();
      return res.status(200).json({ status: r.status, url: u.href, html, cookies: fresh });
    }

    throw new HttpError(502, 'Quá nhiều lần chuyển hướng');
  } catch (e) {
    if (guard.isClientClosed() || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (guard.isTimedOut() || (e && e.message === 'Timeout')) {
      return res.status(504).json({
        error: 'Vượt quá thời gian chờ (20s) - diễn đàn hoặc Cloudflare phản hồi quá chậm',
      });
    }
    const status = (e && Number.isInteger(e.statusCode)) ? e.statusCode : 502;
    const msg = String((e && e.message) || e || 'Lỗi proxy không xác định');
    return res.status(status).json({ error: msg });
  } finally {
    guard.cleanup();
  }
};
