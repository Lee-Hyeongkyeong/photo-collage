// 오프라인에서도 앱이 열리도록 앱 파일을 캐시한다.
// 파일을 수정해 배포할 때는 VERSION 을 올려주세요.
const VERSION = 'v6';
const CACHE = `travel-collage-${VERSION}`;
const ASSETS = [
  './', './index.html', './css/style.css', './config.js', './manifest.webmanifest',
  './js/app.js', './js/layout.js', './js/render.js', './js/pdf.js', './js/storage.js', './js/gdrive.js',
  './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('travel-collage-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 같은 출처 요청: 캐시를 먼저 보여주고 뒤에서 최신으로 갱신 (stale-while-revalidate)
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
        .catch(() => cached);
      return cached || network;
    }),
  );
});
