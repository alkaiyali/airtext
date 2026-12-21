const CACHE_NAME = 'airtext-v8'
const CORE_ASSETS = ['/', '/theme.js', '/manifest.webmanifest', '/icons/icon-180.png', '/icons/icon-192.png', '/icons/icon-512.png', '/fonts/instrument-sans-latin-wght.woff2']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await cache.addAll(CORE_ASSETS)
      // The hashed JS/CSS (and lazy pairing chunks) cannot be listed here —
      // their names change every build. Discover them from the served
      // index.html, then follow one hop into the entry JS (lazy chunks are
      // referenced from there, not from the HTML), so a first visit genuinely
      // precaches the offline shell instead of relying on incidental
      // HTTP-cache retention.
      try {
        const html = await (await fetch('/', { cache: 'no-cache' })).text()
        const assets = new Set()
        const queue = []
        const addAsset = (raw) => {
          const path = raw.startsWith('/') ? raw : `/${raw}`
          if (assets.has(path)) return
          assets.add(path)
          if (path.endsWith('.js')) queue.push(path)
        }
        // HTML uses root-relative "/assets/..." URLs.
        for (const match of html.matchAll(/(?:src|href)="(\/?assets\/[^"]+)"/g)) addAsset(match[1])
        // Vite 8 emits lazy-chunk references inside the entry JS as relative
        // "assets/Name-hash.js" strings (no leading slash), and lazy chunks
        // reference further chunks (JoinScanner -> jsQR). Follow them
        // recursively, bounded so a surprising file cannot loop forever.
        let fetched = 0
        while (queue.length > 0 && fetched < 32) {
          const asset = queue.shift()
          fetched += 1
          try {
            const js = await (await fetch(asset)).text()
            for (const match of js.matchAll(/(?:^|["'(/=])(assets\/[A-Za-z0-9_-]+\.(?:js|css))/g)) addAsset(match[1])
          } catch { /* one hop is best-effort */ }
        }
        await Promise.allSettled([...assets].map((asset) => cache.add(asset)))
      } catch { /* offline install: core assets only */ }
    }).then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))).then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== location.origin) return

  // Never cache the WebSocket room route or invite URLs: the ?join= param is
  // a bearer credential and must not persist in a cache keyed without it.
  // Invite NAVIGATIONS still fall back to the cached shell when the network
  // is unreachable (the app explains that sharing needs a connection).
  if (url.pathname.startsWith('/room/')) return

  // Always go to the network first for the app shell and assets; only fall
  // back to cache when offline. This guarantees fresh code after deploys.
  event.respondWith(
    fetch(request).then((response) => {
      if (response.ok && !url.search) {
        const copy = response.clone()
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => undefined)
      }
      return response
    }).catch(async () => {
      const exact = await caches.match(request)
      if (exact) return exact
      // Navigations (including ?join= invite landings) degrade to the cached
      // shell rather than a browser error page — but never resolve undefined
      // when even the shell is missing.
      if (request.mode === 'navigate') {
        const shell = await caches.match('/')
        if (shell) return shell
      }
      return Response.error()
    }),
  )
})
