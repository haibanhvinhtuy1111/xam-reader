// api/forum.js - CommonJS Serverless function lấy danh sách chủ đề theo Box (không phụ thuộc cheerio)
const { UA, HttpError, assertPublic, authorized, createAbortGuard } = require('./_lib');

let staticDomainCfg = { domain: 'https://xamvn.help', fallbacks: [] };
try {
  staticDomainCfg = require('../domain.json');
} catch {}

const DEFAULT_MIRRORS = [...new Set([
  ...(process.env.XAMVN_DOMAINS ? String(process.env.XAMVN_DOMAINS).split(/[,\s]+/).filter(Boolean) : []),
  staticDomainCfg.domain,
  ...(Array.isArray(staticDomainCfg.fallbacks) ? staticDomainCfg.fallbacks : []),
  'https://xamvn.help',
  'https://xamvn.com',
  'https://xamvn.team',
  'https://xamvn.blog',
  'https://xamvn.work',
  'https://xamvn.id',
  'https://xamvn.vc',
].filter(Boolean))];
const VALID_FORUM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,120}$/i;
const VALID_ORDERS = new Set([
  'last_post_date',
  'post_date',
  'reply_count',
  'view_count',
  'first_post_reaction_score',
]);

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  laquo: '«',
  raquo: '»',
};

function decodeEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    }
    const lower = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : full;
  });
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = String(tagStr || '').match(re);
  if (!m) return '';
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

/**
 * Trích xuất các khối thẻ cân bằng (VD: <div class="... structItem--thread ...">...</div>)
 * mà không bị lỗi khi có các thẻ con cùng tên lồng nhau.
 */
function extractTagBlocks(html, tagName, classToken) {
  const blocks = [];
  const openRe = new RegExp(
    `<${tagName}\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${classToken}\\b[^"]*"|'[^']*\\b${classToken}\\b[^']*')[^>]*>`,
    'gi',
  );
  const tagTokenRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, 'gi');

  let match;
  while ((match = openRe.exec(html)) !== null) {
    const startIdx = match.index;
    const openTag = match[0];
    let depth = 1;
    tagTokenRe.lastIndex = startIdx + openTag.length;

    let endIdx = -1;
    let t;
    while ((t = tagTokenRe.exec(html)) !== null) {
      const isClose = t[1] === '/';
      const isSelfClosing = !isClose && /\/>\s*$/.test(t[0]);
      if (isSelfClosing) continue;
      depth += isClose ? -1 : 1;
      if (depth === 0) {
        endIdx = t.index + t[0].length;
        break;
      }
    }

    if (endIdx !== -1) {
      blocks.push({
        openTag,
        innerHtml: html.slice(startIdx + openTag.length, endIdx - (`</${tagName}>`).length),
        outerHtml: html.slice(startIdx, endIdx),
      });
      openRe.lastIndex = endIdx;
    }
  }
  return blocks;
}

function isCloudflareChallenge(html, status) {
  return /<title>\s*(Just a moment|Attention Required)/i.test(html || '') ||
    ((status === 403 || status === 503) && /cf-chl|challenge-platform|cloudflare/i.test(html || ''));
}

/** Phân tích HTML trang Box XenForo 2 thành danh sách threads & totalPages không cần cheerio */
function parseForumHtml(html, domain = '') {
  const sourceHtml = String(html || '');
  const threadBlocks = extractTagBlocks(sourceHtml, 'div', 'structItem--thread');
  const threads = [];
  const seenIds = new Set();

  for (const block of threadBlocks) {
    const openClasses = getAttr(block.openTag, 'class');
    const inner = block.innerHtml;

    const titleBlocks = extractTagBlocks(inner, 'div', 'structItem-title');
    const titleHtml = titleBlocks.length ? titleBlocks[0].innerHtml : inner;

    // Lấy toàn bộ thẻ <a> trong .structItem-title (hỗ trợ cả /threads/ và /r/ của xamvn.com)
    const linkMatches = [...titleHtml.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
    let mainLink = null;
    for (const lm of linkMatches) {
      const attrs = lm[1];
      const cls = getAttr(attrs, 'class');
      const href = getAttr(attrs, 'href');
      if (/\blabelLink\b/i.test(cls) || /[?&]prefix_id=/i.test(href)) continue;
      if (/\/(?:threads|r)\//i.test(href)) {
        mainLink = { href, text: stripTags(lm[2]) };
      }
    }
    if (!mainLink && linkMatches.length) {
      const last = linkMatches[linkMatches.length - 1];
      mainLink = { href: getAttr(last[1], 'href'), text: stripTags(last[2]) };
    }
    if (!mainLink || !mainLink.text) continue;

    const rawHref = mainLink.href || '';
    const threadIdMatch = rawHref.match(/\/?(?:threads|r)\/([^/?#]+)/i);
    const id = threadIdMatch ? threadIdMatch[1] : rawHref;
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    // Lấy prefix từ .label trong .structItem-title
    const prefixMatch = titleHtml.match(/<span\b[^>]*\bclass\s*=\s*(?:"[^"]*\blabel\b[^"]*"|'[^']*\blabel\b[^']*')[^>]*>([\s\S]*?)<\/span>/i);
    const prefix = prefixMatch ? (stripTags(prefixMatch[1]) || null) : null;

    // Lấy author từ data-author hoặc .username trong .structItem-minor
    let author = getAttr(block.openTag, 'data-author');
    if (!author) {
      const minorBlocks = extractTagBlocks(inner, 'div', 'structItem-minor');
      const minorHtml = minorBlocks.length ? minorBlocks[0].innerHtml : inner;
      const userMatch = minorHtml.match(/<(?:a|span)\b[^>]*\bclass\s*=\s*(?:"[^"]*\busername\b[^"]*"|'[^']*\busername\b[^']*')[^>]*>([\s\S]*?)<\/(?:a|span)>/i);
      author = userMatch ? stripTags(userMatch[1]) : '';
    }

    // Lấy replies & views từ .structItem-cell--meta <dd>
    const metaBlocks = extractTagBlocks(inner, 'div', 'structItem-cell--meta');
    const metaHtml = metaBlocks.length ? metaBlocks[0].innerHtml : '';
    const dds = [...metaHtml.matchAll(/<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)].map((m) => stripTags(m[1]));
    const replies = dds[0] || '0';
    const views = dds.length > 1 ? dds[dds.length - 1] : '0';

    // Lấy thời gian bài mới nhất từ .structItem-cell--latest <time>
    const latestBlocks = extractTagBlocks(inner, 'div', 'structItem-cell--latest');
    const latestHtml = latestBlocks.length ? latestBlocks[0].innerHtml : inner;
    const timeMatch = latestHtml.match(/<time\b([^>]*)>([\s\S]*?)<\/time>/i);
    const lastPostTime = timeMatch
      ? (getAttr(timeMatch[1], 'datetime') || stripTags(timeMatch[2]))
      : '';

    const isSticky = /\bis-sticky\b/i.test(openClasses) || /\bstructItem-status--sticky\b/i.test(inner);
    const hasImage = /\b(?:structItem-status--image|fa-image)\b/i.test(inner);

    let fullUrl = rawHref;
    if (domain && rawHref && !/^https?:\/\//i.test(rawHref)) {
      try { fullUrl = new URL(rawHref, domain.replace(/\/+$/, '') + '/').href; } catch {}
    }

    threads.push({
      id,
      url: fullUrl,
      title: mainLink.text,
      prefix,
      author,
      replies,
      views,
      lastPostTime,
      isSticky,
      hasImage,
    });
  }

  // Tìm tổng số trang từ .pageNav-main / .pageNav-page
  let totalPages = 1;
  const pageNavBlocks = extractTagBlocks(sourceHtml, 'ul', 'pageNav-main');
  const navSearchArea = pageNavBlocks.length ? pageNavBlocks.map((b) => b.innerHtml).join(' ') : sourceHtml;

  for (const pm of navSearchArea.matchAll(/<li\b[^>]*\bclass\s*=\s*(?:"[^"]*\bpageNav-page\b[^"]*"|'[^']*\bpageNav-page\b[^']*')[^>]*>([\s\S]*?)<\/li>/gi)) {
    const innerLi = pm[1];
    const hrefNum = innerLi.match(/page-(\d+)/i);
    const textNum = parseInt(stripTags(innerLi).replace(/[^\d]/g, ''), 10);
    const n = hrefNum ? parseInt(hrefNum[1], 10) : textNum;
    if (Number.isFinite(n) && n > totalPages) totalPages = n;
  }

  return { threads, totalPages };
}

async function fetchWithFallback(paths, mirrors, signal) {
  let lastErr = null;
  for (const domain of mirrors) {
    for (const path of paths) {
      try {
        let cur = `${domain}${path}`;
        let res = null;
        let finalTarget = null;
        for (let hop = 0; hop < 4; hop++) {
          const target = await assertPublic(cur);
          finalTarget = target;
          res = await fetch(target, {
            headers: {
              'user-agent': UA,
              'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'accept-language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
              'referer': `${target.origin}/`,
              'sec-fetch-dest': 'document',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-site': 'same-origin',
            },
            redirect: 'manual',
            signal,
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
        if (!res || !res.ok) {
          try { await res?.body?.cancel(); } catch {}
          lastErr = new Error(`HTTP ${res ? res.status : 502} từ ${domain}`);
          continue;
        }
        const html = await res.text();
        if (isCloudflareChallenge(html, res.status)) {
          lastErr = new Error(`Cloudflare chặn ${domain}`);
          continue;
        }
        if (html.includes('structItem--thread') || html.includes('p-body-main')) {
          return { html, domain: finalTarget.origin };
        }
      } catch (e) {
        if (signal && signal.aborted) throw e;
        lastErr = e;
      }
    }
  }
  throw lastErr || new Error('Không thể kết nối tới các nguồn diễn đàn');
}

async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'Chỉ hỗ trợ GET' });
  }

  const query = req.query || {};
  const providedKey = (req.headers && req.headers['x-key']) || query.k;
  if (!authorized(providedKey)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(401).json({ error: 'Sai hoặc thiếu khóa truy cập (ACCESS_KEY)' });
  }

  const forumId = String(query.forumId || 'chuyen-tro-linh-tinh.19').trim();
  if (!VALID_FORUM_ID_RE.test(forumId) || forumId.includes('..')) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'Mã chuyên mục (forumId) không hợp lệ' });
  }

  const rawPage = parseInt(String(query.page || '1'), 10);
  const currentPage = Number.isFinite(rawPage) ? Math.min(9999, Math.max(1, rawPage)) : 1;

  const rawOrder = String(query.order || 'last_post_date').trim();
  const order = VALID_ORDERS.has(rawOrder) ? rawOrder : 'last_post_date';

  const rawPrefix = String(query.prefix_id || '').trim();
  if (rawPrefix && !/^\d+$/.test(rawPrefix)) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(400).json({ error: 'prefix_id không hợp lệ' });
  }

  const guard = createAbortGuard(res, 20000);

  try {
    let mirrors = DEFAULT_MIRRORS;
    if (query.domain) {
      const custom = await assertPublic(String(query.domain).trim());
      mirrors = [custom.origin, ...DEFAULT_MIRRORS.filter((m) => m !== custom.origin)];
    }

    const params = new URLSearchParams();
    if (order !== 'last_post_date') params.set('order', order);
    if (rawPrefix) params.set('prefix_id', rawPrefix);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const pageSegment = currentPage > 1 ? `page-${currentPage}` : '';

    const paths = [
      `/box/${forumId}/${pageSegment}${qs}`,
      `/r/${forumId}/${pageSegment}${qs}`,
      `/forums/${forumId}/${pageSegment}${qs}`,
    ];

    const { html, domain } = await fetchWithFallback(paths, mirrors, guard.signal);
    const { threads, totalPages } = parseForumHtml(html, domain);

    res.setHeader(
      'Cache-Control',
      process.env.ACCESS_KEY
        ? 'private, max-age=30'
        : 'public, s-maxage=30, stale-while-revalidate=60',
    );
    return res.status(200).json({
      source: domain,
      forumId,
      currentPage,
      totalPages,
      threads,
    });
  } catch (e) {
    if (guard.isClientClosed() || res.writableEnded) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (guard.isTimedOut() || (e && e.message === 'Timeout')) {
      return res.status(504).json({ error: 'Hết thời gian chờ khi tải danh sách chuyên mục' });
    }
    const status = (e && Number.isInteger(e.statusCode)) ? e.statusCode : 502;
    return res.status(status).json({ error: String((e && e.message) || e) });
  } finally {
    guard.cleanup();
  }
}

handler._parseForumHtml = parseForumHtml;
handler._decodeEntities = decodeEntities;

module.exports = handler;
