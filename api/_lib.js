const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const { tlsFetch, getTlsInfo, buildBrowserHeaders } = require('./_tls');

// User-Agent fallback khi không dùng impit (khi impit hoạt động sẽ dùng UA khớp 100% TLS/HTTP2 fingerprint)
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

function isPrivateIpv4Parts(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return (
    a === 0 ||                               // 0.0.0.0/8 (This network)
    a === 10 ||                              // 10.0.0.0/8 (RFC1918)
    (a === 100 && b >= 64 && b <= 127) ||    // 100.64.0.0/10 (CGNAT)
    a === 127 ||                             // 127.0.0.0/8 (Loopback)
    (a === 169 && b === 254) ||              // 169.254.0.0/16 (Link-local / Cloud Metadata)
    (a === 172 && b >= 16 && b <= 31) ||     // 172.16.0.0/12 (RFC1918)
    (a === 192 && b === 0 && c === 0) ||     // 192.0.0.0/24 (IETF Protocol)
    (a === 192 && b === 0 && c === 2) ||     // 192.0.2.0/24 (TEST-NET-1)
    (a === 192 && b === 88 && c === 99) ||   // 192.88.99.0/24 (6to4 Relay Anycast)
    (a === 192 && b === 168) ||              // 192.168.0.0/16 (RFC1918)
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 (Benchmark)
    (a === 198 && b === 51 && c === 100) ||  // 198.51.100.0/24 (TEST-NET-2)
    (a === 203 && b === 0 && c === 113) ||   // 203.0.113.0/24 (TEST-NET-3)
    a >= 224                                 // 224.0.0.0/4 Multicast & 240.0.0.0/4 Reserved
  );
}

/** Phân giải địa chỉ IPv6 (kể cả dạng rút gọn :: hoặc nhúng IPv4) thành 8 nhóm 16-bit */
function parseIpv6Groups(raw) {
  let s = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!s || s.includes('%')) return null;

  // Chuyển phần IPv4 nhúng ở cuối (VD: ::ffff:127.0.0.1) thành 2 nhóm hex
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4Part = s.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const [a, b, c, d] = v4Part.split('.').map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/** Chặn toàn diện địa chỉ nội bộ / SSRF (IPv4, IPv6, IPv4-mapped, NAT64, 6to4, Teredo, link-local...) */
function isPrivateIp(ip) {
  const s = String(ip || '').trim().replace(/^\[|\]$/g, '');
  if (!s) return true;

  if (net.isIPv4(s)) {
    const parts = s.split('.').map(Number);
    return isPrivateIpv4Parts(parts[0], parts[1], parts[2], parts[3]);
  }

  if (s.includes('%')) return true;

  const g = parseIpv6Groups(s);
  if (!g) return true; // Fail-closed nếu IP không hợp lệ

  const isZero = (from, to) => {
    for (let i = from; i <= to; i++) if (g[i] !== 0) return false;
    return true;
  };

  // :: (unspecified) và ::1 (loopback)
  if (isZero(0, 6) && (g[7] === 0 || g[7] === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped) và ::/96 (IPv4-compatible)
  if (isZero(0, 4) && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (isZero(0, 3) && g[4] === 0xffff && g[5] === 0) {
    return isPrivateIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g[0] === 0x0064 && g[1] === 0xff9b && isZero(2, 5)) {
    return isPrivateIpv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
  }

  // 64:ff9b:1::/48 (NAT64 local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;

  // 0100::/64 (Discard-Only), 2001:db8::/32 (Documentation), 2001::/32 (Teredo)
  if (g[0] === 0x0100 && isZero(1, 3)) return true;
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000)) return true;

  // 2002::/16 (6to4 nhúng IPv4 trong g[1], g[2])
  if (g[0] === 0x2002) {
    return isPrivateIpv4Parts(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
  }

  // fc00::/7 (ULA), fe80::/10 (Link-local), fec0::/10 (Site-local), ff00::/8 (Multicast)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

const BLOCKED_HOST_RE = /(^|\.)(localhost|local|internal|home\.arpa|localhost\.localdomain)$/i;

/** Chỉ cho phép http/https cổng 80/443, không chứa userinfo, phân giải ra IP công cộng (và khớp ALLOWED_HOSTS nếu có). */
async function assertPublic(urlStr, opts = {}) {
  const raw = String(urlStr || '').trim();
  if (!raw || raw.length > 8192) throw new HttpError(400, 'URL không hợp lệ');

  let u;
  try { u = new URL(raw); } catch { throw new HttpError(400, 'URL không hợp lệ'); }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new HttpError(400, 'Chỉ hỗ trợ giao thức http/https');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'URL không được chứa thông tin đăng nhập');
  }
  if (u.port && u.port !== '80' && u.port !== '443') {
    throw new HttpError(403, 'Cổng không được phép');
  }

  // Gỡ ngoặc vuông IPv6 ([::1] -> ::1) và dấu chấm cuối tên miền (example.com. -> example.com)
  const rawHost = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!rawHost || BLOCKED_HOST_RE.test(rawHost)) {
    throw new HttpError(403, 'Địa chỉ nội bộ bị chặn');
  }

  const allow = (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().replace(/\.+$/, '').toLowerCase())
    .filter(Boolean);
  if (allow.length && !allow.some((h) => rawHost === h || rawHost.endsWith('.' + h))) {
    throw new HttpError(403, 'Tên miền không nằm trong ALLOWED_HOSTS');
  }

  const lookup = opts.lookup || dns.lookup;
  let ips;
  if (net.isIP(rawHost)) {
    ips = [{ address: rawHost }];
  } else {
    try {
      ips = await lookup(rawHost, { all: true, verbatim: true });
    } catch {
      throw new HttpError(502, 'Không phân giải được tên miền đích');
    }
  }

  if (!Array.isArray(ips) || !ips.length || ips.some((x) => isPrivateIp(x && x.address))) {
    throw new HttpError(403, 'Địa chỉ nội bộ bị chặn');
  }

  return u;
}

/** Nếu có đặt biến môi trường ACCESS_KEY thì bắt buộc client gửi đúng khóa (chống Timing Attack). */
function authorized(provided) {
  const k = process.env.ACCESS_KEY;
  if (!k) return true;
  const val = Array.isArray(provided) ? provided[0] : provided;
  const a = Buffer.from(String(val || ''));
  const b = Buffer.from(k);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Loại bỏ ký tự điều khiển CRLF để chống HTTP Header Injection */
function sanitizeHeaderValue(val, maxLen = 1024) {
  return String(val || '').replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
}

/** Kiểm tra Referer hợp lệ (http/https, không chứa userinfo/CRLF), trả về fallbackOrigin nếu không hợp lệ */
function safeReferer(ref, fallbackOrigin) {
  if (!ref) return fallbackOrigin;
  try {
    const u = new URL(sanitizeHeaderValue(ref, 2048));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fallbackOrigin;
    if (u.username || u.password) return fallbackOrigin;
    u.hash = '';
    return u.href;
  } catch {
    return fallbackOrigin;
  }
}

const MULTI_PART_TLDS = new Set([
  'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'info.vn',
  'co.uk', 'org.uk', 'co.jp', 'com.au', 'com.sg', 'com.hk', 'com.tw', 'com.cn',
]);

function baseSite(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!h || net.isIP(h)) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const last2 = parts.slice(-2).join('.');
  if (MULTI_PART_TLDS.has(last2) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return last2;
}

/** Kiểm tra hai hostname có cùng site gốc không (dùng để khoanh vùng cookie khi redirect) */
function sameSiteHost(hostA, hostB) {
  const a = String(hostA || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  const b = String(hostB || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (net.isIP(a) || net.isIP(b)) return false;
  return baseSite(a) === baseSite(b);
}

/** Lấy mảng header Set-Cookie an toàn trên mọi runtime Node/Edge */
function getSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().filter(Boolean);
  }
  const raw = headers.get('set-cookie');
  if (!raw) return [];
  return raw.split(/,(?=\s*[A-Za-z0-9_.-]+\s*=)/).filter(Boolean);
}

/** Phân tích 1 dòng Set-Cookie, nhận diện cả trường hợp server yêu cầu xóa cookie (Max-Age<=0 / Expires quá khứ / deleted) */
function parseSetCookie(sc) {
  const parts = String(sc || '').split(';').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const eq = parts[0].indexOf('=');
  if (eq <= 0) return null;
  const name = parts[0].slice(0, eq).trim();
  const value = parts[0].slice(eq + 1).trim();
  if (!name || /[\s\r\n;,]/.test(name)) return null;

  let deleted = value === '' || value.toLowerCase() === 'deleted';
  let domain = '';
  for (let i = 1; i < parts.length; i++) {
    const kv = parts[i];
    const idx = kv.indexOf('=');
    const attrName = (idx < 0 ? kv : kv.slice(0, idx)).trim().toLowerCase();
    const attrVal = idx < 0 ? '' : kv.slice(idx + 1).trim();
    if (attrName === 'max-age') {
      const sec = Number(attrVal);
      if (Number.isFinite(sec) && sec <= 0) deleted = true;
    } else if (attrName === 'expires') {
      const ts = Date.parse(attrVal);
      if (Number.isFinite(ts) && ts <= Date.now()) deleted = true;
    } else if (attrName === 'domain') {
      domain = attrVal.replace(/^\.+/, '').toLowerCase();
    }
  }
  return { name, value, deleted, domain };
}

/**
 * Quản lý AbortController an toàn cho Node 18/20/22 trên Vercel.
 * QUAN TRỌNG: Dùng `res.on('close')` kiểm tra `!res.writableEnded` thay vì `req.on('close')`
 * vì trong Node.js 16+, `req` phát sự kiện 'close' ngay sau khi đọc xong request body (trước khi response hoàn tất).
 */
function createAbortGuard(res, timeoutMs = 20000) {
  const controller = new AbortController();
  const state = { timedOut: false, clientClosed: false, cleaned: false };
  const abortCallbacks = new Set();

  let timerId = timeoutMs > 0
    ? setTimeout(() => {
        state.timedOut = true;
        controller.abort(new Error('Timeout'));
      }, timeoutMs)
    : null;

  const onResClose = () => {
    // Chỉ hủy khi kết nối đóng TRƯỚC lúc response kết thúc bình thường
    if (res && !res.writableEnded) {
      state.clientClosed = true;
      if (timerId) { clearTimeout(timerId); timerId = null; }
      controller.abort(new Error('ClientClosed'));
      for (const cb of abortCallbacks) {
        try { cb(); } catch {}
      }
    }
  };

  if (res && typeof res.on === 'function') {
    res.on('close', onResClose);
  }

  const clearTimer = () => {
    if (timerId) { clearTimeout(timerId); timerId = null; }
  };

  const cleanup = () => {
    if (state.cleaned) return;
    state.cleaned = true;
    clearTimer();
    abortCallbacks.clear();
    if (res) {
      if (typeof res.off === 'function') res.off('close', onResClose);
      else if (typeof res.removeListener === 'function') res.removeListener('close', onResClose);
    }
  };

  return {
    controller,
    signal: controller.signal,
    isTimedOut: () => state.timedOut,
    isClientClosed: () => state.clientClosed,
    onClientAbort: (cb) => { if (typeof cb === 'function') abortCallbacks.add(cb); },
    clearTimer,
    cleanup,
  };
}

module.exports = {
  UA,
  HttpError,
  isPrivateIp,
  assertPublic,
  authorized,
  sanitizeHeaderValue,
  safeReferer,
  sameSiteHost,
  getSetCookies,
  parseSetCookie,
  createAbortGuard,
  tlsFetch,
  getTlsInfo,
  buildBrowserHeaders,
};
