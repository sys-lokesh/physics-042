const CACHE = 'physics042-pwa-v12';
const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './phy_logo.png',
  './github_browser_backend.js',
  './sql_runtime/sql-wasm.js',
  './sql_runtime/sql-wasm.wasm',
  './db/physics042_jee.db',
  './vendor/tailwind.js',
  './vendor/fonts/fonts.css',
  './vendor/fonts/inter-var.woff2',
  './vendor/fonts/jetbrains-mono-var.woff2',
  './vendor/katex/katex.min.css',
  './vendor/katex/katex.min.js',
  './vendor/katex/auto-render.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(PRECACHE).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Never cache GitHub API or non-GET calls
  if (e.request.method !== 'GET' || url.hostname === 'api.github.com' || url.pathname.startsWith('/api/')) return;
  const isNetworkFirst = url.origin === self.location.origin && (
    url.pathname.endsWith('/index.html') ||
    url.pathname.endsWith('/github_browser_backend.js') ||
    url.pathname.endsWith('/manifest.json') ||
    url.pathname.endsWith('/physics-042/') ||
    url.pathname === '/'
  );
  if (isNetworkFirst) {
    e.respondWith(
      fetch(e.request).then((resp) => {
        if (resp && resp.status === 200) {
          const clone = resp.clone();
          caches.open(CACHE).then((c) => c.put(e.request, clone));
        }
        return resp;
      }).catch(() => caches.match(e.request))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((resp) => {
      if (resp && resp.status === 200 && url.origin === self.location.origin) {
        const clone = resp.clone();
        caches.open(CACHE).then((c) => c.put(e.request, clone));
      }
      return resp;
    }).catch(() => hit))
  );
});
