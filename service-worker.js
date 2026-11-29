const CACHE_NAME = 'note-pwa-v18';

const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './style.css?v=13',
  './style.css?v=18',
  './publication.js?v=18',
  './musique.js?v=18',
  './publication.js',
  './musique.js',
  './pwa.js',
  './service-worker.js',
  './manifest.webmanifest',
  './assets/icons/note-192.png',
  './assets/icons/note-512.png',
  './assets/icons/logonote.png',
  './assets/icons/profil.png',
  './assets/icons/crayon.png',
  './assets/icons/disquette.png',
  './assets/icons/accessibilite.png',
  './assets/icons/disquevinyle.png',
  './assets/icons/dyslexie.png',
  './assets/icons/dyslexiebis.png',
  './assets/icons/recadre.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(
        APP_SHELL.map(async (asset) => {
          try {
            await cache.add(asset);
          } catch (err) {
            // Do not abort installation if a non-critical asset is temporarily missing.
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Only handle GET
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Navigation (HTML): network-first for faster updates, fallback to cache when offline
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, response.clone());
          return response;
        } catch (err) {
          const cached = await caches.match(request);
          if (cached) return cached;
          const fallback = await caches.match('./index.html');
          return fallback || new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })()
    );
    return;
  }

  // App shell: network-first pour recevoir les mises à jour dès que possible
  if (url.origin === self.location.origin) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, response.clone());
          return response;
        } catch (err) {
          // Hors ligne : fallback sur le cache
          const cached = await caches.match(request);
          if (cached) return cached;
          const fallback = await caches.match('./index.html');
          return fallback || new Response('Offline', { status: 503, statusText: 'Offline' });
        }
      })()
    );
    return;
  }

  // Cross-origin (ex: YouTube): network-first
  event.respondWith(
    (async () => {
      try {
        return await fetch(request);
      } catch (err) {
        return new Response('', { status: 503, statusText: 'Offline' });
      }
    })()
  );
});
