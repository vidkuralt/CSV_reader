// Offline copy of the app. The saved version is served at once and refreshed in the background,
// so a new release shows up on the next visit. CSV files never pass through here.
const CACHE = 'csv-viewer-pro-v2';
const FILES = [
  './', 'csv-viewer.html', 'viewer.js', 'csv-worker.js', 'manifest.json', 'icon-192.png', 'icon-512.png',
  'images/favicon-32x32.png', 'images/favicon-96x96.png', 'images/apple-icon-180x180.png',
  'fonts/dm-serif-display-latin-400-normal.woff2', 'fonts/dm-serif-display-latin-ext-400-normal.woff2',
  'fonts/ibm-plex-mono-latin-400-normal.woff2', 'fonts/ibm-plex-mono-latin-ext-400-normal.woff2',
  'fonts/instrument-sans-latin-wght-normal.woff2', 'fonts/instrument-sans-latin-ext-wght-normal.woff2',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  // Other apps on vidkuralt.github.io share this storage, so only remove our own old caches.
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('csv-viewer-pro-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const saved = await cache.match(request, { ignoreSearch: true });
    const fresh = fetch(request, { cache: 'no-cache' }).then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    });
    if (!saved) return fresh;
    event.waitUntil(fresh.catch(() => {}));
    return saved;
  }));
});
