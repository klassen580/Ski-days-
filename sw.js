// Ski Days offline worker: the app opens with no signal and shows the last snow and weather it saw.
const CACHE = 'skidays-v8';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'images/hero.jpg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-180.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
const fresh = async req => {   // network first, so updates and new snow reports show at once; the saved copy when offline
  try {
    const r = await fetch(req);
    if (r && (r.ok || r.type === 'opaque') && req.method === 'GET') {
      // one saved copy per address: drop cache-busting ?t= so the cache doesn't grow on every open
      const u = new URL(req.url); if (u.origin === location.origin) u.search = '';
      const c = await caches.open(CACHE); await c.put(u.href, r.clone()); trim(c);
    }
    return r;
  }
  catch (e) { const hit = await caches.match(req, {ignoreSearch: true}); if (hit) return hit; if (req.mode === 'navigate') return caches.match('index.html'); throw e; }
};
const trim = async c => {   // keep the app shell plus the most recent 80 saved responses
  const keys = await c.keys(), extra = keys.filter(k => !SHELL.some(f => k.url.endsWith('/' + f.replace('./', ''))));
  for (const k of extra.slice(0, Math.max(0, extra.length - 80))) await c.delete(k);
};
const saved = async req => {   // pictures, icons and fonts: the saved copy first
  const hit = await caches.match(req); if (hit) return hit;
  const r = await fetch(req); if (r && (r.ok || r.type === 'opaque')) { const c = await caches.open(CACHE); c.put(req, r.clone()); } return r;
};
self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (/\.(png|jpe?g|webp|svg|woff2?)$/.test(u.pathname) || u.hostname.endsWith('gstatic.com')) { e.respondWith(saved(req)); return; }
  if (u.origin === location.origin || /open-meteo\.com|avalanche\.ca|fonts\.googleapis\.com/.test(u.hostname)) { e.respondWith(fresh(req)); return; }
});

// Pow alerts: the GitHub job (scripts/pow_alerts.py) sends {title, body, url}
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { d = {body: e.data ? e.data.text() : ''}; }
  e.waitUntil(self.registration.showNotification(d.title || 'Ski Days', {body: d.body || '', icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'skidays-pow', renotify: true, data: {url: d.url || './'}}));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(ws => {
    for (const w of ws) if ('focus' in w) return w.focus();
    return self.clients.openWindow(self.registration.scope);   // the address this copy of the app lives at
  }));
});
