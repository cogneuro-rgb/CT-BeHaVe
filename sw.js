/* BEHaVE service worker — cache-first so the app works fully offline after the first visit. */
const VERSION = 'behave-v0.1.0';
const SHELL = ['./', 'index.html', 'src/core.js', 'src/app.js', 'src/style.css', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', (e) => {
  // The page asks us to pre-cache the (large) offline OCR engine once, when the user first uses OCR.
  if (e.data && e.data.type === 'cache-ocr') {
    e.waitUntil(caches.open(VERSION).then((c) => c.addAll(e.data.urls).catch(() => {})));
  }
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
    if (res.ok && !req.headers.has('range')) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match('index.html'))));
});
