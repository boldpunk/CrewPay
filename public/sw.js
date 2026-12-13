// Офлайн-режим: сеть в приоритете (свежие ставки и релизы), кэш — запасной вариант.
const CACHE = 'crewpay-v3';

// Сразу кладём в кэш страницу и её скрипты/стили: мини-приложение откроется и без сети,
// даже если после первого визита страницу ещё ни разу не перезагружали.
async function precache() {
  const c = await caches.open(CACHE);
  const res = await fetch('./', { cache: 'no-cache' });
  if (!res.ok) return;
  const html = await res.clone().text();
  await c.put('./', res);
  const assets = [...html.matchAll(/(?:src|href)="((?:\.\/|\/)?assets\/[^"]+)"/g)].map((m) => new URL(m[1], self.registration.scope).href);
  await Promise.all(assets.map((u) => c.add(u).catch(() => {})));
}
self.addEventListener('install', (e) => {
  e.waitUntil(precache().catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // Ответы API (аккаунт, ставки, листки) не кладём в кэш устройства.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/payments/')) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./'))),
  );
});
