/* BEHaVE service worker — network-first for the app files (so updates arrive immediately when online), cache-first for the big offline OCR files; everything works offline after the first visit. */
const VERSION = 'behave-v0.8.0';
const SHELL = ['./', 'index.html', 'src/core.js', 'src/pdf.js', 'src/dicom.js', 'src/app.js', 'src/style.css', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'assets/cophe-logo.jpg'];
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
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const put = (res) => { if (res.ok && !req.headers.has('range')) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); } return res; };
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then(put)));
  } else {
    e.respondWith(fetch(req).then(put).catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('index.html'))));
  }
});
