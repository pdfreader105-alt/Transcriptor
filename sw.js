// শ্রুতি — অফলাইন ক্যাশ
const V = 'shruti-v12', CDN = 'shruti-cdn';
const SHELL = ['./', './index.html', './app.js', './i18n.js', './worker.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './shruti_youtube.ipynb'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('shruti-') && k !== V && k !== CDN).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const r = e.request; if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    // নেটওয়ার্ক আগে (নতুন সংস্করণ পেতে), না পেলে ক্যাশ
    e.respondWith(fetch(r).then(res => { const c = res.clone(); caches.open(V).then(x => x.put(r, c)); return res; }).catch(() => caches.match(r, { ignoreSearch: true })));
  } else if (u.hostname === 'cdn.jsdelivr.net' || u.hostname.endsWith('gstatic.com') || u.hostname === 'fonts.googleapis.com') {
    // লাইব্রেরি ও ফন্ট: ক্যাশ আগে
    e.respondWith(caches.open(CDN).then(async c => (await c.match(r)) || fetch(r).then(res => { if (res.ok || res.type === 'opaque') c.put(r, res.clone()); return res; })));
  }
  // মডেল ফাইল (huggingface) Transformers.js নিজেই ক্যাশ করে
});
