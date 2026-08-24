/* Offline shell for the staff app. Location data is never cached — it is
   queued in the page itself and posted when the signal returns. */
const CACHE = 'hca-staff-v1';
const SHELL = [
  '/staff/',
  '/staff/index.html',
  '/staff/staff.css',
  '/staff/staff.js',
  '/staff/icon.svg',
  '/shared/app.css',
  '/shared/api.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) return;

  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(request, copy));
          }
          return res;
        })
        .catch(() => hit || caches.match('/staff/index.html'));
      return hit || network;
    })
  );
});
