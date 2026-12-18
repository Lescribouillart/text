const CACHE_NAME = 'note-pwa-v33';

const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './style.css?v=25',
  './publication.js?v=28',
  './musique.js?v=22',
  './publication.js',
  './musique.js',
  './pwa.js',
  './service-worker.js',
  './manifest.webmanifest?v=3',
  './assets/icons/note-taskbar-192.png',
  './assets/icons/note-taskbar-512.png',
  './assets/icons/logonote.png',
  './assets/icons/profil.png',
  './assets/icons/crayon.png',
  './assets/icons/disquette.png',
  './assets/icons/accessibilite.png',
  './assets/icons/disquevinyle.png',
  './assets/icons/dyslexie.png',
  './assets/icons/dyslexiebis.png',
  './assets/icons/recadre.png',
  './assets/glisser.png'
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

  // Requêtes externes (Supabase, YouTube…) : on laisse le navigateur les gérer lui-même.
  // Le Service Worker ne doit jamais fabriquer de fausse réponse (ex. un 503 vide),
  // sinon les vraies erreurs réseau sont masquées.
  return;
});
