const SHELL_CACHE_NAME = 'csw-arcade-shell-v45-direct-p2p-coturn';
const ENGINE_CACHE_NAME = 'csw-arcade-engine-v8';
const ROMS_CACHE_NAME = 'csw-arcade-roms-v1';

// Assets essentiels du moteur WebAssembly (FBNeo + EmulatorJS)
const ENGINE_ASSETS = [
  '/emulatorjs/loader.js',
  '/emulatorjs/emulator.min.js',
  '/emulatorjs/emulator.min.css',
  '/emulatorjs/version.json',
  '/emulatorjs/localization/en-US.json',
  '/emulatorjs/localization/fr-FR.json',
  '/emulatorjs/localization/fr.json',
  '/emulatorjs/cores/reports/fbneo.json',
  '/emulatorjs/cores/fbneo-wasm.data',
  '/emulatorjs/cores/fbneo-legacy-wasm.data',
  '/emulatorjs/compression/extract7z.js',
  '/emulatorjs/compression/extractzip.js',
  '/emulatorjs/compression/libunrar.js',
  '/emulatorjs/compression/libunrar.wasm'
];

// Assets de l'interface et du shell CSW-Arcade
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/player.html',
  '/app/data/arcade-catalog.json',
  '/app/data/extended-catalogs.json',
  '/app/data/java-catalog.json',
  '/app/stages/emu-frame.html',
  '/app/stages/dos-frame.html',
  '/app/stages/j2me-frame.html',
  '/manifest.json',
  '/favicon.png',
  '/roms-manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
];

// Installation résiliente : mise en cache garantie sans échec atomique bloquant
self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(ENGINE_CACHE_NAME).then(async (cache) => {
        console.log('[CSW-Arcade SW] Précache autonome du moteur WebAssembly (FBNeo)...');
        await Promise.allSettled(
          ENGINE_ASSETS.map((url) =>
            cache.add(url).catch((err) => console.warn('[CSW-Arcade SW] Warning cache moteur:', url, err.message))
          )
        );
      }),
      caches.open(SHELL_CACHE_NAME).then(async (cache) => {
        console.log('[CSW-Arcade SW] Précache du shell applicatif...');
        await Promise.allSettled(
          SHELL_ASSETS.map((url) =>
            cache.add(url).catch((err) => console.warn('[CSW-Arcade SW] Warning cache shell:', url, err.message))
          )
        );
      })
    ]).then(() => self.skipWaiting())
  );
});

// Activation : nettoyage des anciennes versions de caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== SHELL_CACHE_NAME && name !== ENGINE_CACHE_NAME)
          .map((name) => {
            console.log('[CSW-Arcade SW] Nettoyage ancien cache obsolète:', name);
            return caches.delete(name);
          })
      );
    }).then(() => self.clients.claim())
  );
});

// Interception réseau avec stratégies optimisées pour le mode 100% hors-ligne
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1') return;
  const url = new URL(event.request.url);

  // Ignorer les API dynamiques de salons, le benchmark et les flux WebSockets / WebRTC
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/ws/') ||
    url.pathname.includes('benchmark') ||
    url.protocol === 'ws:' ||
    url.protocol === 'wss:'
  ) {
    return;
  }

  // 0. CACHE-FIRST POUR LES ROMS ARCADE/CONSOLE (< 60 Mo) afin d'éviter de re-télécharger depuis l'Europe à chaque partie
  if (url.pathname.startsWith('/roms/') && !event.request.headers.get('range')) {
    event.respondWith(
      caches.open(ROMS_CACHE_NAME).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res && res.status === 200) {
              const len = Number(res.headers.get('content-length') || 0);
              if (len > 0 && len < 65 * 1024 * 1024) {
                cache.put(event.request, res.clone());
              }
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // 1. STRATÉGIE CACHE-FIRST POUR LE MOTEUR EMULATORJS ET WASM
  // Permet un démarrage instantané 100% hors-ligne sans dépendance réseau une fois hébergé
  if (url.pathname.startsWith('/emulatorjs/') || url.hostname.includes('cdn.emulatorjs.org')) {
    event.respondWith(
      caches.match(event.request, { ignoreSearch: true }).then((cachedResponse) => {
        if (cachedResponse) {
          return cachedResponse;
        }
        return caches.match(url.pathname).then((pathCached) => {
          if (pathCached) return pathCached;
          return fetch(event.request).then((networkResponse) => {
            const ct = (networkResponse?.headers?.get('content-type') || '').toLowerCase();
            if (networkResponse && ((networkResponse.status === 200 && !ct.includes('text/html')) || networkResponse.type === 'opaque')) {
              const clone = networkResponse.clone();
              caches.open(ENGINE_CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return networkResponse;
          }).catch(() => caches.match(url.pathname));
        });
      })
    );
    return;
  }

  // 2. STRATÉGIE POUR LES ASSETS STATIQUES LOCAUX (Vite Chunks, CSS, Images, HTML)
  if (url.origin === self.location.origin) {
    if (event.request.mode === 'navigate') {
      event.respondWith(
        fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              const clone = networkResponse.clone();
              caches.open(SHELL_CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return networkResponse;
          })
          .catch(async () => {
            return (
              (await caches.match(url.pathname)) ||
              (await caches.match(event.request, { ignoreSearch: true })) ||
              (await caches.match('/index.html')) ||
              (await caches.match('/'))
            );
          })
      );
      return;
    }

    // Stratégie Network-First pour les assets locaux pour toujours obtenir les dernières mises à jour
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(SHELL_CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return networkResponse;
        })
        .catch(() => caches.match(event.request))
    );
  }
});

// 3. NOTIFICATIONS WEB PUSH (Défis, Invitations Vocales/Groupe, Demandes d'amis & Messages Privés)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'CSW-Arcade',
    body: 'Nouvelle notification en direct !',
    icon: '/icons/icon-192.png',
    badge: '/favicon.png',
    tag: 'csw_push_default',
    url: '/',
    data: {},
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: payload.icon || '/icons/icon-192.png',
      badge: payload.badge || '/favicon.png',
      tag: payload.tag || 'csw_push_default',
      renotify: true,
      vibrate: [120, 60, 120],
      data: { url: payload.url || '/', ...(payload.data || {}) },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.postMessage({ type: 'PUSH_NOTIFICATION_CLICK', data: event.notification.data || {} });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
