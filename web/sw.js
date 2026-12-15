// Service worker: o app abre mesmo sem rede (a parte ao vivo precisa de internet).
// Estratégia: rede primeiro (sempre código novo), cache como reserva.
const CACHE = 'radarlive-v3';
const SHELL = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'js/main.js', 'js/boot-check.js', 'js/config.js', 'js/geo.js', 'js/ui.js', 'js/alerts.js', 'js/device.js',
  'js/map.js', 'js/route.js', 'js/sync.js', 'js/share.js', 'js/track.js',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return; // tiles, OSRM etc. vão direto
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;

  // Rede primeiro; se o servidor demorar (ex.: "acordando"), abre o app pelo cache em vez de ficar em branco.
  const net = fetch(req).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  });
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
  e.respondWith(
    Promise.race([net, timeout]).catch(async () =>
      (await caches.match(req, { ignoreSearch: true })) ||
      (req.mode === 'navigate' && (await caches.match('index.html'))) ||
      net),
  );
});
