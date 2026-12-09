// 오프라인에서도 앱이 열리도록 앱 파일을 저장해 둔다.
// 인터넷이 되면 항상 최신 파일을 먼저 받아오고(network-first), 안 될 때만 저장본을 쓴다.
// → 새로 배포하면 다음에 열 때 바로 새 버전이 적용된다. (VERSION 은 배포할 때 올려주세요)
const VERSION = 'v7';
const CACHE = `travel-collage-${VERSION}`;
const ASSETS = [
  './', './index.html', './css/style.css', './config.js', './manifest.webmanifest',
  './js/app.js', './js/layout.js', './js/render.js', './js/pdf.js', './js/storage.js', './js/gdrive.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('travel-collage-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req, { cache: 'no-cache' }); // 서버에 바뀐 게 있는지 꼭 확인
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      const cached = await cache.match(req, { ignoreSearch: true });
      return cached || Response.error();
    }
  })());
});
