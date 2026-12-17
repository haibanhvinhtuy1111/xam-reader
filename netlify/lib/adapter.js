'use strict';

const { Writable } = require('node:stream');

const BINARY_CT_RE = /^(image|video|audio)\/|^(?:application|binary)\/octet-stream|^application\/(?:zip|pdf)/i;

/**
 * Bộ chuyển đổi Netlify Function (Lambda v1 event) -> chuẩn Node/Vercel (req, res)
 * giúp tái sử dụng 100% logic của api/proxy.js, api/img.js, api/forum.js, api/resolve-domain.js
 * mà không cần trùng lặp code giữa Vercel và Netlify.
 */
function wrapVercelHandler(apiHandler) {
  return async function netlifyHandler(event) {
    const headers = {};
    for (const [k, v] of Object.entries(event.headers || {})) {
      if (v !== undefined) headers[String(k).toLowerCase()] = String(v);
    }

    const query = { ...(event.queryStringParameters || {}) };
    let body = event.body || '';
    if (body && event.isBase64Encoded) {
      body = Buffer.from(body, 'base64').toString('utf8');
    }

    const req = {
      method: String(event.httpMethod || 'GET').toUpperCase(),
      url: event.rawUrl || event.path || '/',
      headers,
      query,
      body,
    };

    const outHeaders = {};
    const chunks = [];
    let statusCode = 200;

    const res = new Writable({
      write(chunk, encoding, callback) {
        if (chunk !== undefined && chunk !== null) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding || 'utf8'));
        }
        res.headersSent = true;
        callback();
      },
    });

    res.statusCode = 200;
    res.headersSent = false;

    res.status = (code) => {
      statusCode = Number(code) || 200;
      res.statusCode = statusCode;
      return res;
    };

    res.setHeader = (name, value) => {
      if (!name || value === undefined) return;
      outHeaders[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    };

    res.getHeader = (name) => outHeaders[String(name).toLowerCase()];

    res.json = (obj) => {
      if (!res.getHeader('content-type')) {
        res.setHeader('content-type', 'application/json; charset=utf-8');
      }
      res.headersSent = true;
      res.end(JSON.stringify(obj));
      return res;
    };

    const origEnd = res.end.bind(res);
    res.end = (chunk, encoding, cb) => {
      res.headersSent = true;
      return origEnd(chunk, encoding, cb);
    };

    const finishPromise = new Promise((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });

    try {
      await apiHandler(req, res);
      if (!res.writableEnded) res.end();
      await finishPromise;
    } catch (err) {
      if (!res.writableEnded) {
        statusCode = (err && Number.isInteger(err.statusCode)) ? err.statusCode : 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        chunks.length = 0;
        chunks.push(Buffer.from(JSON.stringify({ error: String((err && err.message) || err || 'Lỗi server') }), 'utf8'));
      }
    }

    const buf = Buffer.concat(chunks);
    const ct = outHeaders['content-type'] || '';
    const isBinary = BINARY_CT_RE.test(ct);

    return {
      statusCode,
      headers: outHeaders,
      body: isBinary ? buf.toString('base64') : buf.toString('utf8'),
      isBase64Encoded: isBinary,
    };
  };
}

module.exports = { wrapVercelHandler };
