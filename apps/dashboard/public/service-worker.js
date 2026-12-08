const CACHE_NAME = 'rumfa-room-shell-v6';
// A local copy (ng serve, a dev build): file names don't change with the code, so nothing is cached there
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(self.location.hostname);
const APP_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/config.js', '/icons/app-192.png', '/icons/app-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((name) => name.startsWith('rumfa-room-') && name !== CACHE_NAME).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (LOCAL) return;
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) void caches.open(CACHE_NAME).then((cache) => cache.put('/index.html', response.clone()));
          return response;
        })
        .catch(async () => (await caches.match('/index.html')) || Response.error()),
    );
    return;
  }

  if (url.pathname === '/config.js') {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.ok) void caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
        return response;
      }).catch(async () => (await caches.match(request)) || Response.error()),
    );
    return;
  }

  if (/\.(?:js|css|png|jpe?g|svg|webp|ico|woff2?)$/i.test(url.pathname) || url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request).then((response) => {
        if (response.ok) void caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
        return response;
      })),
    );
  }
});

const ICON = '/icons/app-192.png';
/** Where a tap on each kind of notification goes in the Room */
function openPath(d) {
  switch (d.template) {
    case 'new_message': return d.channel_id ? `/messages?c=${d.channel_id}` : '/messages';
    case 'callback_request': return '/messages';
    case 'case_assigned': case 'case_escalated': case 'case_overdue': case 'case_updated': case 'case_task':
      return d.case_id ? `/room/case/${d.case_id}` : '/room';
    default: return d.case_id ? `/room/case/${d.case_id}` : '/';
  }
}

/** Is this window on that chat? */
function showsChat(url, id) { const u = new URL(url); return u.pathname === '/messages' && u.searchParams.get('c') === id; }

// Notifications (Web Push): shown even when the app is closed; a tap opens the right screen
self.addEventListener('push', (event) => {
  let m = {};
  try { m = event.data ? event.data.json() : {}; } catch { m = { title: 'Rumfa', body: event.data ? event.data.text() : '' }; }
  const data = m.data || {};
  // an app call reached this phone: the caller's screen turns from "Calling…" to "Ringing…" (the address carries a key for this call)
  if (data.template === 'app_call' && typeof data.rang_url === 'string' && data.rang_url.startsWith('http')) {
    event.waitUntil(fetch(data.rang_url, { method: 'POST', mode: 'no-cors' }).catch(() => undefined));
  }
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    // already reading that chat in a window in front: no notification (like a chat app)
    if (data.channel_id && wins.some((w) => w.focused && showsChat(w.url, data.channel_id))) return;
    return self.registration.showNotification(m.title || 'Rumfa', {
    body: m.body || '', data, icon: ICON, badge: ICON,
    // no tag: a tagged notification that replaces another may go silently into macOS's Notification Centre (no
    // banner), as chat messages did; a burst is already one notification with a count (merged on the server)
    requireInteraction: data.template === 'app_call' || data.template === 'live_view_request',
    });
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = openPath(event.notification.data || {});
  const url = new URL(path, self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const w = wins.find((x) => new URL(x.url).origin === self.location.origin);
    // the app is open: bring it forward and tell it which screen to show (no reload, so no PIN again)
    if (w) return w.focus().then(() => w.postMessage({ type: 'rumfa-open', path })).catch(() => self.clients.openWindow(url));
    return self.clients.openWindow(url);
  }));
});
