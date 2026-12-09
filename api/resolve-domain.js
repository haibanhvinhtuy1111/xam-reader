// api/resolve-domain.js - Quét song song & tự động phát hiện tên miền Xamvn đang hoạt động (xác thực XenForo 2)
const { UA, assertPublic, authorized, createAbortGuard } = require('./_lib');

let staticDomainCfg = { domain: 'https://xamvn.help', fallbacks: [] };
try {
  staticDomainCfg = require('../domain.json');
} catch {}

const HARDCODED_FALLBACKS = [
  'https://xamvn.help',
  'https://xamvn.team',
  'https://xamvn.blog',
  'https://xamvn.work',
  'https://xamvn.link',
  'https://xamvn.vc',
  'https://xamvn.id',
  'https://xamvn.xyz',
  'https://xamvn.gay',
  'https://xamvn.me',
  'https://xamvn.skin',
  'https://xamvn.sh',
  'https://xamvn.io',
  'https://xamvn.day',
  'https://xamvn.net',
  'https://xamvn.com',
];

const MAX_CANDIDATES = 20;
const MAX_PROBE_BYTES = 220_000;
const PROBE_TIMEOUT_MS = 4800;

function normalizeOrigin(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || !u.hostname.includes('.')) return null;
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? ':' + u.port : ''}`;
  } catch {
    return null;
  }
}

function getDefaultCandidates() {
  const list = [];
  const push = (v) => {
    const o = normalizeOrigin(v);
    if (o && !list.includes(o)) list.push(o);
  };

  if (process.env.XAMVN_DOMAINS) {
    for (const part of String(process.env.XAMVN_DOMAINS).split(/[,\s]+/)) push(part);
  }
  if (staticDomainCfg && staticDomainCfg.domain) push(staticDomainCfg.domain);
  if (staticDomainCfg && Array.isArray(staticDomainCfg.fallbacks)) {
    for (const fb of staticDomainCfg.fallbacks) push(fb);
  }
  for (const h of HARDCODED_FALLBACKS) push(h);
  return list;
}

async function readHeadLimited(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(Buffer.from(value.buffer, value.byteOffset, take));
        total += take;
        if (total >= maxBytes) {
          try { await reader.cancel(); } catch {}
          break;
        }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function isCloudflareChallenge(html, status) {
  const h = String(html || '');
  return /<title>\s*(Just a moment|Attention Required)/i.test(h)
    || ((status === 403 || status === 503) && /cf-chl|challenge-platform|cloudflare/i.test(h));
}

/**
 * Xác thực HTML có thực sự là diễn đàn XenForo 2 đang hoạt động (tránh nhận nhầm trang parked / chặn nhà mạng)
 * đồng thời tự động nhận diện kiểu đường dẫn bài viết (/r/ vs /threads/) và chuyên mục (/box/ vs /forums/ vs /r/).
 */
function classifyForumHtml(html, status, finalUrl = '') {
  const h = String(html || '');
  const titleMatch = h.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';

  if (isCloudflareChallenge(h, status)) {
    return { status: 'cf', title: title || 'Cloudflare Challenge', canonicalOrigin: null, threadRoute: '/threads/', forumRoute: '/forums/' };
  }
  if (status < 200 || status >= 400) {
    return { status: 'down', title, canonicalOrigin: null, threadRoute: '/threads/', forumRoute: '/forums/' };
  }

  const xfSignals = [
    /data-xf-init=/i,
    /XF\.config\s*=/i,
    /name="_xfToken"|data-csrf="/i,
    /class="[^"]*\bp-body-main\b/i,
    /class="[^"]*\bnode--forum\b/i,
    /class="[^"]*\bstructItem--thread\b/i,
    /class="[^"]*\bp-navgroup\b/i,
    /data-template="forum_list"/i,
  ];
  const matchedSignals = xfSignals.reduce((acc, re) => acc + (re.test(h) ? 1 : 0), 0);

  if (matchedSignals < 1) {
    return { status: 'parked', title, canonicalOrigin: null, threadRoute: '/threads/', forumRoute: '/forums/' };
  }

  let canonicalOrigin = null;
  const canonMatch = h.match(/<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i)
    || h.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']canonical["']/i)
    || h.match(/<meta\b[^>]*property=["']og:url["'][^>]*content=["']([^"']+)["']/i);
  if (canonMatch) {
    const co = normalizeOrigin(canonMatch[1]);
    if (co && /(?:^|\.)(xamvn|xamvl)\./i.test(new URL(co).hostname)) {
      canonicalOrigin = co;
    }
  }

  const hasBoxLinks = /href=["'](?:https?:\/\/[^"']+)?\/box\/[^"']+["']/i.test(h);
  const hasForumsLinks = /href=["'](?:https?:\/\/[^"']+)?\/forums\/[^"']+["']/i.test(h);
  const hasRThreads = /href=["'](?:https?:\/\/[^"']+)?\/r\/(?:[^"'/?#]*\.)?\d{4,}(?:\/|["'])/i.test(h);
  const hasThreadsLinks = /href=["'](?:https?:\/\/[^"']+)?\/threads\/[^"']+["']/i.test(h);

  const forumRoute = hasBoxLinks ? '/box/' : (hasForumsLinks ? '/forums/' : '/r/');
  const threadRoute = (hasBoxLinks || (hasRThreads && !hasThreadsLinks)) ? '/r/' : '/threads/';

  return {
    status: 'ok',
    title: title || finalUrl,
    canonicalOrigin,
    threadRoute,
    forumRoute,
  };
}

async function probeDomain(rawOrigin, { signal = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const input = normalizeOrigin(rawOrigin);
  if (!input) {
    return { input: String(rawOrigin || ''), finalOrigin: '', status: 'down', ms: 0, error: 'URL không hợp lệ' };
  }
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Timeout')), timeoutMs);
  const onExt = () => ac.abort(new Error('Aborted'));
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); return { input, finalOrigin: input, status: 'down', ms: 0, error: 'Aborted' }; }
    signal.addEventListener('abort', onExt, { once: true });
  }

  try {
    let cur = input + '/';
    let finalOrigin = input;
    let res = null;

    for (let hop = 0; hop < 4; hop++) {
      const target = await assertPublic(cur);
      finalOrigin = target.origin;
      res = await fetch(target, {
        method: 'GET',
        headers: {
          'user-agent': UA,
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
          'upgrade-insecure-requests': '1',
          'sec-fetch-dest': 'document',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-site': hop === 0 ? 'none' : 'cross-site',
        },
        redirect: 'manual',
        signal: ac.signal,
      });

      const loc = res.headers.get('location');
      if (loc && res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel(); } catch {}
        cur = new URL(loc, target).href;
        res = null;
        continue;
      }
      break;
    }

    if (!res) {
      return { input, finalOrigin, status: 'down', ms: Date.now() - t0, error: 'Quá nhiều lần chuyển hướng' };
    }

    const html = await readHeadLimited(res, MAX_PROBE_BYTES);
    const info = classifyForumHtml(html, res.status, cur);
    const resolvedOrigin = (info.status === 'ok' && info.canonicalOrigin) ? info.canonicalOrigin : finalOrigin;

    return {
      input,
      finalOrigin: resolvedOrigin,
      redirected: resolvedOrigin !== input,
      httpStatus: res.status,
      status: info.status,
      ms: Date.now() - t0,
      title: info.title,
      threadRoute: info.threadRoute,
      forumRoute: info.forumRoute,
    };
  } catch (e) {
    return {
      input,
      finalOrigin: input,
      status: 'down',
      ms: Date.now() - t0,
      error: String((e && e.message) || e || 'Lỗi kết nối').slice(0, 120),
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExt);
  }
}

function extractDiscoveredDomains(html, existingSet = new Set()) {
  const found = [];
  const text = String(html || '');
  // Quét cả URL thô và URL percent-encoded (uddg= / RU=)
  let decoded = text;
  try { decoded = text + ' ' + decodeURIComponent(text.replace(/%(?![0-9A-Fa-f]{2})/g, '%25')); } catch {}
  const re = /https?:\/\/(?:www\.)?(xamvn|xamvl)\.([a-z]{2,10})(?=[/"'\s<>?#&]|$)/gi;
  let m;
  while ((m = re.exec(decoded)) !== null) {
    const origin = `https://${m[1].toLowerCase()}.${m[2].toLowerCase()}`;
    if (!existingSet.has(origin) && !found.includes(origin)) {
      found.push(origin);
    }
    if (found.length >= 6) break;
  }
  return found;
}

async function discoverNewDomains(existingSet, signal) {
  const queries = [
    'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent('xamvn "chuyện trò linh tinh" OR "cổng làng" OR "cộng đồng xe ôm"'),
    'https://www.bing.com/search?q=' + encodeURIComponent('xamvn "chuyện trò linh tinh" OR "xamvn mới nhất"'),
  ];
  const discovered = [];
  await Promise.allSettled(queries.map(async (qUrl) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 4500);
    const onExt = () => ac.abort();
    if (signal) signal.addEventListener('abort', onExt, { once: true });
    try {
      const target = await assertPublic(qUrl);
      const r = await fetch(target, {
        headers: {
          'user-agent': UA,
          'accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
          'accept-language': 'vi-VN,vi;q=0.9,en;q=0.7',
        },
        signal: ac.signal,
      });
      if (!r.ok) return;
      const html = await readHeadLimited(r, 180_000);
      for (const dom of extractDiscoveredDomains(html, existingSet)) {
        if (!discovered.includes(dom)) discovered.push(dom);
      }
    } catch {} finally {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onExt);
    }
  }));
  return discovered.slice(0, 6);
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Vary', 'X-Key');

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Chỉ hỗ trợ GET' });
  }

  const query = req.query || {};
  const providedKey = (req.headers && req.headers['x-key']) || query.k;
  if (!authorized(providedKey)) {
    return res.status(401).json({ error: 'Sai hoặc thiếu khóa truy cập (ACCESS_KEY)' });
  }

  const guard = createAbortGuard(res, 16000);

  try {
    const candidates = [];
    const addCand = (v) => {
      const o = normalizeOrigin(v);
      if (o && !candidates.includes(o) && candidates.length < MAX_CANDIDATES) candidates.push(o);
    };

    if (query.candidates) {
      for (const part of String(query.candidates).split(/[,\s]+/)) addCand(part);
    }
    for (const def of getDefaultCandidates()) addCand(def);

    const prefer = normalizeOrigin(query.prefer);
    const probed = await Promise.all(candidates.map((c) => probeDomain(c, { signal: guard.signal })));

    const existingSet = new Set(candidates);
    for (const p of probed) {
      if (p.finalOrigin) existingSet.add(p.finalOrigin);
    }

    let discovered = [];
    const hasOkAlready = probed.some((p) => p.status === 'ok');
    const wantDiscover = query.discover === '1' || !hasOkAlready;
    if (wantDiscover && !guard.signal.aborted) {
      const newDoms = await discoverNewDomains(existingSet, guard.signal);
      if (newDoms.length) {
        const extra = await Promise.all(newDoms.map((d) => probeDomain(d, { signal: guard.signal })));
        discovered = newDoms;
        probed.push(...extra);
      }
    }

    // Gom trùng theo finalOrigin, giữ bản có trạng thái tốt hơn / nhanh hơn
    const rank = { ok: 3, cf: 2, parked: 1, down: 0 };
    const byOrigin = new Map();
    for (const item of probed) {
      const key = item.finalOrigin || item.input;
      const prev = byOrigin.get(key);
      if (!prev || rank[item.status] > rank[prev.status] || (rank[item.status] === rank[prev.status] && item.ms < prev.ms)) {
        byOrigin.set(key, item);
      }
    }

    const results = [...byOrigin.values()].sort((a, b) => {
      const rd = rank[b.status] - rank[a.status];
      return rd !== 0 ? rd : a.ms - b.ms;
    });

    const okList = results.filter((r) => r.status === 'ok');
    const cfList = results.filter((r) => r.status === 'cf');

    let bestItem = null;
    if (okList.length) {
      const prefOk = prefer ? okList.find((r) => r.finalOrigin === prefer || r.input === prefer) : null;
      bestItem = (prefOk && prefOk.ms <= okList[0].ms + 500) ? prefOk : okList[0];
    } else if (cfList.length) {
      const prefCf = prefer ? cfList.find((r) => r.finalOrigin === prefer || r.input === prefer) : null;
      bestItem = prefCf || cfList[0];
    }

    guard.clearTimer();
    return res.status(200).json({
      best: bestItem ? bestItem.finalOrigin : null,
      bestStatus: bestItem ? bestItem.status : 'down',
      bestRoute: bestItem ? { threadRoute: bestItem.threadRoute || '/threads/', forumRoute: bestItem.forumRoute || '/forums/' } : null,
      discovered,
      results,
    });
  } catch (e) {
    if (guard.isClientClosed() || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    return res.status(502).json({ error: String((e && e.message) || e || 'Lỗi quét tên miền') });
  } finally {
    guard.cleanup();
  }
}

handler._classifyForumHtml = classifyForumHtml;
handler._extractDiscoveredDomains = extractDiscoveredDomains;
handler._probeDomain = probeDomain;
handler._getDefaultCandidates = getDefaultCandidates;
handler._normalizeOrigin = normalizeOrigin;

module.exports = handler;
