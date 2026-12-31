'use strict';

/**
 * api/_tls.js - Tầng giả lập TLS Fingerprint (JA3/JA4) & HTTP/2 (Akamai SETTINGS/pseudo-header order)
 * siêu nhẹ bằng `impit` (Rust native N-API addon trên patched rustls + h2),
 * tiêu thụ RAM cực thấp (~10-25MB, tái sử dụng 1 singleton client duy nhất) và tự động fallback
 * về Node.js native fetch nếu native addon không khả dụng hoặc bị tắt qua TLS_IMPERSONATE=0.
 */

const NATIVE_FETCH = global.fetch;

const DEFAULT_FALLBACK_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SUPPORTED_BROWSERS = new Set([
  'chrome',
  'chrome100',
  'chrome101',
  'chrome104',
  'chrome107',
  'chrome110',
  'chrome116',
  'chrome124',
  'chrome125',
  'chrome131',
  'chrome136',
  'chrome142',
  'chrome151',
  'chrome155',
  'chrome156',
  'chrome157',
  'firefox',
  'firefox128',
  'firefox133',
  'firefox135',
  'firefox144',
  'firefox158',
  'ios18',
]);

const ALLOWED_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
]);

let impitLoaded = false;
let ImpitClass = null;
let impitLoadError = null;

let cachedClient = null;
let cachedClientKey = '';

function loadImpit() {
  if (impitLoaded) return ImpitClass;
  impitLoaded = true;
  try {
    const mod = require('impit');
    if (mod && typeof mod.Impit === 'function') {
      ImpitClass = mod.Impit;
    } else {
      impitLoadError = new Error('Module impit không xuất lớp Impit');
    }
  } catch (err) {
    impitLoadError = err;
    ImpitClass = null;
  }
  return ImpitClass;
}

function isTlsImpersonateEnabled() {
  const raw = String(process.env.TLS_IMPERSONATE ?? '1').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off' && raw !== 'no';
}

function resolveBrowserProfile(override) {
  const candidate = String(override || process.env.TLS_BROWSER || 'chrome').trim().toLowerCase();
  return SUPPORTED_BROWSERS.has(candidate) ? candidate : 'chrome';
}

function resolveUpstreamProxy(override) {
  const raw = String(override ?? process.env.UPSTREAM_PROXY_URL ?? '').trim();
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol)) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}

function isChromiumProfile(profile) {
  return String(profile || '').startsWith('chrome');
}

function isIosProfile(profile) {
  return String(profile || '').startsWith('ios');
}

/**
 * Suy luận bộ header Client Hints (sec-ch-ua*) đồng bộ với User-Agent tùy chỉnh của Chromium.
 * Trả về null nếu UA là Safari / iOS / Firefox / trình duyệt không gửi Client Hints.
 */
function buildClientHintsForUa(customUa) {
  const ua = String(customUa || '');
  if (!ua) return null;
  // Trình duyệt trên iOS (Safari, CriOS, FxiOS, EdgiOS) đều dùng WebKit và không gửi sec-ch-ua
  if (/\b(?:iPhone|iPad|iPod|CriOS|FxiOS|EdgiOS)\b/i.test(ua)) return null;

  const edgeMatch = ua.match(/\bEdg(?:A)?\/(\d+)/i);
  const chromeMatch = ua.match(/\b(?:Chrome|Chromium)\/(\d+)/i);
  if (!edgeMatch && !chromeMatch) return null;

  const ver = edgeMatch ? edgeMatch[1] : chromeMatch[1];
  const mobile = /\bMobile\b/i.test(ua) ? '?1' : '?0';
  let platform = '"Windows"';
  if (/\bAndroid\b/i.test(ua)) platform = '"Android"';
  else if (/\bMacintosh\b|\bMac OS X\b/i.test(ua)) platform = '"macOS"';
  else if (/\bCrOS\b/i.test(ua)) platform = '"Chrome OS"';
  else if (/\bLinux\b/i.test(ua)) platform = '"Linux"';

  const brandList = edgeMatch
    ? `"Not_A Brand";v="24", "Chromium";v="${ver}", "Microsoft Edge";v="${ver}"`
    : `"Google Chrome";v="${ver}", "Chromium";v="${ver}", "Not_A Brand";v="24"`;

  return {
    'sec-ch-ua': brandList,
    'sec-ch-ua-mobile': mobile,
    'sec-ch-ua-platform': platform,
  };
}

/**
 * Lấy singleton Impit client (1 instance duy nhất cho cấu hình hiện hành để tối thiểu hóa RAM
 * và tránh ghi đè cấu hình HTTP/2 SETTINGS / thứ tự pseudo-header dùng chung trong tiến trình).
 */
function getTlsClient(opts = {}) {
  if (!isTlsImpersonateEnabled()) return null;
  const Impit = loadImpit();
  if (!Impit) return null;

  const browser = resolveBrowserProfile(opts.browser);
  const proxyUrl = resolveUpstreamProxy(opts.proxyUrl);
  const ignoreTlsErrors = opts._ignoreTlsErrors === true;
  const key = `${browser}|${proxyUrl || ''}|${ignoreTlsErrors ? '1' : '0'}`;

  if (cachedClient && cachedClientKey === key) {
    return cachedClient;
  }

  const clientOpts = {
    browser,
    followRedirects: false,
    ignoreTlsErrors,
  };
  if (proxyUrl) clientOpts.proxyUrl = proxyUrl;

  cachedClient = new Impit(clientOpts);
  cachedClientKey = key;
  return cachedClient;
}

/**
 * Xây dựng bộ header nhất quán với TLS/HTTP2 fingerprint (tránh xung đột UA / Client Hints / Sec-Fetch).
 *
 * @param {object} params
 * @param {'document'|'media'|'script'} [params.kind='document']
 * @param {string} [params.customUa=''] User-Agent do người dùng/caller chỉ định (để trống nếu muốn impit dùng UA chuẩn khớp TLS)
 * @param {string} [params.fallbackUa] UA mặc định khi chạy native fetch fallback
 * @param {string} [params.profile='chrome']
 * @param {boolean} [params.forImpit=true]
 * @param {string} [params.accept]
 * @param {string} [params.acceptLanguage='vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7']
 * @param {string} [params.secFetchDest]
 * @param {string} [params.secFetchMode]
 * @param {string} [params.secFetchSite]
 * @param {string} [params.referer]
 * @param {string} [params.cookie]
 * @param {string} [params.contentType]
 * @param {string} [params.origin]
 * @param {string} [params.range]
 */
function buildBrowserHeaders(params = {}) {
  const {
    kind = 'document',
    customUa = '',
    fallbackUa = DEFAULT_FALLBACK_UA,
    profile = resolveBrowserProfile(),
    forImpit = true,
    accept = '',
    acceptLanguage = 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    secFetchDest = '',
    secFetchMode = '',
    secFetchSite = '',
    referer = '',
    cookie = '',
    contentType = '',
    origin = '',
    range = '',
  } = params;

  const headers = {};

  if (forImpit) {
    // Chỉ ghi đè User-Agent khi caller chủ động truyền UA riêng (VD: kèm cf_clearance hoặc DESKTOP_UA).
    // Nếu không, giữ nguyên UA & sec-ch-ua gốc của profile impit để khớp 100% TLS + HTTP/2 fingerprint.
    if (customUa) {
      headers['user-agent'] = customUa;
      if (isChromiumProfile(profile)) {
        const hints = buildClientHintsForUa(customUa);
        if (hints) {
          Object.assign(headers, hints);
        } else {
          // Gỡ bỏ Client Hints của Chrome khi UA tùy chỉnh là Safari / Firefox / iOS
          headers['sec-ch-ua'] = '';
          headers['sec-ch-ua-mobile'] = '';
          headers['sec-ch-ua-platform'] = '';
        }
      }
    }

    if (kind === 'document') {
      if (accept) headers.accept = accept;
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      headers['sec-fetch-dest'] = secFetchDest || 'document';
      headers['sec-fetch-mode'] = secFetchMode || 'navigate';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
      if (isIosProfile(profile)) {
        // Safari iOS không gửi upgrade-insecure-requests và sec-fetch-user
        headers['upgrade-insecure-requests'] = '';
        headers['sec-fetch-user'] = '';
      }
    } else if (kind === 'media') {
      const dest = secFetchDest || (range ? 'video' : 'image');
      headers.accept = accept || (dest === 'video' ? '*/*' : 'image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8');
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      if (range || dest === 'video') headers['accept-encoding'] = 'identity';
      headers['sec-fetch-dest'] = dest;
      headers['sec-fetch-mode'] = secFetchMode || 'no-cors';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
      headers['upgrade-insecure-requests'] = '';
      headers['sec-fetch-user'] = '';
    } else if (kind === 'script') {
      headers.accept = accept || '*/*';
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      headers['sec-fetch-dest'] = secFetchDest || 'script';
      headers['sec-fetch-mode'] = secFetchMode || 'no-cors';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
      headers['upgrade-insecure-requests'] = '';
      headers['sec-fetch-user'] = '';
    }
  } else {
    // Chế độ native fetch (fallback hoặc mock trong unit test): luôn gắn đầy đủ UA và không gửi header rỗng
    headers['user-agent'] = customUa || fallbackUa;
    if (kind === 'document') {
      headers.accept = accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      headers['upgrade-insecure-requests'] = '1';
      headers['sec-fetch-dest'] = secFetchDest || 'document';
      headers['sec-fetch-mode'] = secFetchMode || 'navigate';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
      headers['sec-fetch-user'] = '?1';
    } else if (kind === 'media') {
      const dest = secFetchDest || (range ? 'video' : 'image');
      headers.accept = accept || (dest === 'video' ? '*/*' : 'image/avif,image/webp,image/apng,image/*,video/*,audio/*,*/*;q=0.8');
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      if (range || dest === 'video') headers['accept-encoding'] = 'identity';
      headers['sec-fetch-dest'] = dest;
      headers['sec-fetch-mode'] = secFetchMode || 'no-cors';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
    } else if (kind === 'script') {
      headers.accept = accept || '*/*';
      if (acceptLanguage) headers['accept-language'] = acceptLanguage;
      headers['sec-fetch-dest'] = secFetchDest || 'script';
      headers['sec-fetch-mode'] = secFetchMode || 'no-cors';
      if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
    }
  }

  if (referer) headers.referer = referer;
  if (cookie) headers.cookie = cookie;
  if (contentType) headers['content-type'] = contentType;
  if (origin) headers.origin = origin;
  if (range) headers.range = range;

  return headers;
}

/**
 * Loại bỏ các header có giá trị rỗng (dùng làm chỉ thị xóa header trong impit)
 * trước khi chuyển tiếp sang native fetch.
 */
function stripEmptyHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null && v !== '') {
      out[k] = v;
    }
  }
  return out;
}

/** Trả về trạng thái engine TLS hiện tại (hữu ích cho header chẩn đoán và kiểm thử). */
function getTlsInfo() {
  if (!isTlsImpersonateEnabled()) {
    return { engine: 'native', profile: 'disabled', label: 'native' };
  }
  const Impit = loadImpit();
  if (!Impit) {
    return {
      engine: 'native',
      profile: 'fallback',
      label: 'native',
      error: impitLoadError ? String(impitLoadError.message || impitLoadError) : undefined,
    };
  }
  const profile = resolveBrowserProfile();
  return { engine: 'impit', profile, label: `impit:${profile}` };
}

/**
 * Thực thi HTTP request với TLS + HTTP/2 fingerprint giả lập trình duyệt (impit).
 * - Tôn trọng global.fetch nếu đã bị mock trong unit test (trừ khi opts._forceImpit = true).
 * - Tự động fallback an toàn sang native fetch nếu impit không tải được hoặc TLS_IMPERSONATE=0.
 */
async function tlsFetch(url, opts = {}) {
  const {
    method = 'GET',
    headers,
    headerSpec,
    body,
    redirect = 'manual',
    signal,
    browser,
    proxyUrl,
    _forceImpit = false,
    _ignoreTlsErrors = false,
  } = opts;

  const isFetchMocked = !_forceImpit && global.fetch !== NATIVE_FETCH;
  const profile = resolveBrowserProfile(browser);
  const client = isFetchMocked
    ? null
    : getTlsClient({ browser: profile, proxyUrl, _ignoreTlsErrors });

  if (client) {
    const finalHeaders = headerSpec
      ? buildBrowserHeaders({ ...headerSpec, profile, forImpit: true })
      : (headers || {});

    const targetUrl = url instanceof URL ? url.href : String(url);
    const reqInit = {
      method,
      headers: finalHeaders,
      redirect,
      signal,
    };
    if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
      reqInit.body = body;
    }
    return client.fetch(targetUrl, reqInit);
  }

  const finalHeaders = headerSpec
    ? buildBrowserHeaders({ ...headerSpec, profile, forImpit: false })
    : stripEmptyHeaders(headers);

  const reqInit = {
    method,
    headers: finalHeaders,
    redirect,
    signal,
  };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    reqInit.body = body;
  }
  return global.fetch(url, reqInit);
}

function _resetTlsClient() {
  cachedClient = null;
  cachedClientKey = '';
}

module.exports = {
  SUPPORTED_BROWSERS,
  isTlsImpersonateEnabled,
  resolveBrowserProfile,
  resolveUpstreamProxy,
  buildClientHintsForUa,
  buildBrowserHeaders,
  getTlsClient,
  getTlsInfo,
  tlsFetch,
  _resetTlsClient,
};
