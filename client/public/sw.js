const CACHE_NAME = 'krikbuzz-live-v3';
const APP_SHELL = ['/manifest.webmanifest', '/favicon.svg', '/index.html'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept WebSockets, auth, or hashed Vite JS/CSS bundles (avoids stale deploys).
  if (url.pathname.startsWith('/ws') || url.pathname.startsWith('/assets/')) return;

  // Network-first for API match reads with cache fallback for offline scorecard.
  if (url.pathname.startsWith('/api/matches')) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  if (url.pathname.startsWith('/api/')) return;

  // Network-first for HTML navigation and SPA routes so redeploys immediately pick up new bundles
  // and refreshing /login or /signup works cleanly offline as well.
  if (
    request.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname === '/index.html' ||
    url.pathname === '/login' ||
    url.pathname === '/signup'
  ) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Cache-first for unhashed static icons/manifest.
  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request))
  );
});
