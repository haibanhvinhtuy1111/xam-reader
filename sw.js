// Phiên bản cache tĩnh (tăng chuỗi này mỗi khi phát hành bản mới để dọn cache cũ, tránh rò rỉ bộ nhớ đệm)
const CACHE_PREFIX = 'xam-reader-cache-';
const CACHE_VERSION = 'xr-v3.0.0';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const STATIC_ASSETS = [
  '/',
  '/styles.css',
  '/js/zip.js',
  '/js/ui-enhance.js',
  '/js/hls-loader.js',
  '/manifest.webmanifest',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(STATIC_ASSETS.map((url) => new Request(url, { cache: 'reload' }))),
    ),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((name) => name !== CACHE_NAME && name.startsWith(CACHE_PREFIX))
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }

  // Chỉ xử lý tài nguyên http/https cùng nguồn gốc, bỏ qua hoàn toàn /api/* và các domain ngoài (ảnh/CDN)
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // Trang chủ / điều hướng: Network-First kèm cập nhật cache offline khi tải thành công
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('/'))),
    );
    return;
  }

  // Tài nguyên tĩnh cùng nguồn (icon, manifest...): Network-First, chỉ cache phản hồi 200 hợp lệ
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req)),
  );
});
