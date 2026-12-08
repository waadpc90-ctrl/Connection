/* Wisaal Service Worker — External Web Push Notifications & Full Offline App Shell */

const CACHE_NAME = 'tajmee-shell-v7';
const RELATIVE_SHELL_ASSETS = [
  './',
  'index.html',
  'icon.svg?v=6',
  'pwa-192x192.png?v=6',
  'pwa-512x512.png?v=6',
  'apple-touch-icon.png?v=6',
];

function getScopeBase() {
  return self.registration && self.registration.scope
    ? self.registration.scope
    : `${self.location.origin}/`;
}

function resolveInScope(relativePath) {
  const scopeBase = getScopeBase();
  if (!relativePath || relativePath === './' || relativePath === '/') {
    return scopeBase;
  }
  const raw = String(relativePath).trim();
  // Reject absolute external URLs, protocol-relative URLs, or unsafe schemes (javascript:, data:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith('//')) {
    return scopeBase;
  }
  const clean = raw.replace(/^\.?\//, '');
  try {
    const resolved = new URL(clean, scopeBase);
    if (resolved.origin !== self.location.origin || !resolved.href.startsWith(scopeBase)) {
      return scopeBase;
    }
    return resolved.href;
  } catch {
    return scopeBase;
  }
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          RELATIVE_SHELL_ASSETS.map((p) => cache.add(resolveInScope(p)))
        )
      )
      .catch(() => undefined)
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      ),
    ])
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Never cache backend API routes or cross-origin Firebase/Firestore/CDN requests
  if (url.origin !== self.location.origin || url.pathname.includes('/api/')) {
    return;
  }

  // Navigation requests: Network-first with offline fallback to cached app shell
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(resolveInScope('index.html'), copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match(resolveInScope('index.html'))
            .then((cached) => cached || caches.match(resolveInScope('./')))
        )
    );
    return;
  }

  // Manifest and PWA brand icons: Network-first so app name/icon updates apply immediately on install
  const isManifestOrBrandIcon =
    url.pathname.endsWith('manifest.webmanifest') ||
    /(?:pwa-192x192|pwa-512x512|pwa-maskable-512x512|apple-touch-icon)\.png$/i.test(url.pathname) ||
    url.pathname.endsWith('/icon.svg');

  if (isManifestOrBrandIcon) {
    event.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return response;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Static same-origin assets (Vite bundles, CSS, fonts): Stale-while-revalidate
  const isCacheableStatic =
    url.pathname.includes('/assets/') ||
    /\.(?:js|mjs|css|png|jpg|jpeg|webp|svg|ico|woff2?)$/i.test(url.pathname);

  if (isCacheableStatic) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          const networkFetch = fetch(req)
            .then((response) => {
              if (response && response.ok) {
                cache.put(req, response.clone());
              }
              return response;
            })
            .catch(() => cached);
          return cached || networkFetch;
        })
      )
    );
  }
});

// Receive real external Web Push payloads even when the browser/app is closed
self.addEventListener('push', (event) => {
  let payload = {
    title: 'إشعار جديد من المدرسة — منصة التجميع',
    body: 'اضغط للاطلاع على آخر تحديثات المدرسة.',
    url: './',
    tag: 'wisaal-alert',
    requireInteraction: false,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' && parsed.body.trim() ? parsed.body : payload.body,
          url: typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : './',
          tag: typeof parsed.tag === 'string' && parsed.tag.trim() ? parsed.tag : payload.tag,
          requireInteraction: Boolean(parsed.requireInteraction),
        };
      }
    } catch {
      const fallbackText = event.data.text();
      if (fallbackText) {
        payload.body = fallbackText;
      }
    }
  }

  const iconUrl = resolveInScope('pwa-192x192.png?v=6');
  const options = {
    body: payload.body,
    icon: iconUrl,
    badge: iconUrl,
    dir: 'rtl',
    lang: 'ar',
    tag: payload.tag,
    renotify: true,
    requireInteraction: payload.requireInteraction,
    vibrate: [180, 90, 180],
    data: {
      url: payload.url,
    },
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

// Focus an open Wisaal window or open the exact Stage/Pass URL when parent taps the notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const rawTarget =
    (event.notification && event.notification.data && event.notification.data.url) || './';
  const targetUrl = resolveInScope(rawTarget);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url === targetUrl && 'focus' in client) {
          return client.focus();
        }
      }
      for (const client of clientList) {
        if (client.url.startsWith(getScopeBase()) && 'navigate' in client && 'focus' in client) {
          return client.navigate(targetUrl).then((navigated) => (navigated ? navigated.focus() : client.focus()));
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
