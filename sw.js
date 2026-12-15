// Caches the whole app on first visit so it then works with no network.
// Bump VERSION whenever any file changes.
const VERSION = 'lightbeam-v3';
const FILES = [
  './', 'index.html', 'css/app.css', 'manifest.webmanifest',
  'js/core.js', 'js/qrgen.js', 'js/frame-worker.js', 'js/scan-core.js', 'js/scan-worker.js', 'js/sender.js', 'js/receiver.js', 'js/app.js',
  'js/flash-core.js', 'js/flash.js',
  'vendor/qrcode.js', 'vendor/jsQR.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request))
  );
});
