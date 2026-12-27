// Підніміть номер версії після будь-якої зміни файлів, щоб телефони отримали оновлення.
const V = 'pmp-v1';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  'manrope-cyrillic-wght-normal.woff2', 'manrope-latin-wght-normal.woff2'];
self.addEventListener('install', (e) => e.waitUntil(
  caches.open(V).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('pmp-') && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(V).then((c) => c.match(e.request, { ignoreSearch: true })
    .then((r) => r || (e.request.mode === 'navigate' ? c.match('index.html') : null) || fetch(e.request))));
});
