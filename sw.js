// Yalnız səhifənin özü keşlənir: əvvəl internet, alınmasa keş
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || !['/', '/index.html'].includes(url.pathname)) return;
  event.respondWith(fetch(event.request)
    .then(res => {
      if (res.ok) { const copy = res.clone(); caches.open('taximov').then(c => c.put('/', copy)); }
      return res;
    })
    .catch(() => caches.match('/')));
});
