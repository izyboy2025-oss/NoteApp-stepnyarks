// Service worker: makes the app shell load instantly and work offline.
// It only touches files from your own site. Supabase API calls (other origin)
// are never intercepted, so notes data always comes straight from Supabase.
//
// Bump VERSION whenever you deploy new files, so old caches get cleaned up.
// (Even if you forget, files refresh in the background on each launch.)
const VERSION = 'notes-v2'
const SHELL = [
  'index.html',
  'manifest.webmanifest',
  'css/style.css',
  'vendor/supabase.js',
  'js/config.js',
  'js/storage.js',
  'js/icons.js',
  'js/dateGroups.js',
  'js/supabaseClient.js',
  'js/auth.js',
  'js/notes.js',
  'js/views/authView.js',
  'js/views/notesListView.js',
  'js/views/noteEditorView.js',
  'js/views/settingsView.js',
  'js/views/trashView.js',
  'js/app.js',
  'favicon.svg',
  'favicon.ico',
  'favicon-32x32.png',
  'favicon-16x16.png',
  'apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
]
const INDEX_URL = new URL('index.html', self.registration.scope).href

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return // never touch Supabase etc.

  if (req.mode === 'navigate') {
    event.respondWith(navigate(event))
  } else {
    event.respondWith(staleWhileRevalidate(event, req))
  }
})

// Open instantly from cache, refresh the cached copy in the background.
async function navigate(event) {
  const cache = await caches.open(VERSION)
  const cached = await cache.match(INDEX_URL)
  const refresh = fetch(INDEX_URL, { cache: 'no-cache' })
    .then((res) => {
      if (res.ok) cache.put(INDEX_URL, res.clone())
      return res
    })
    .catch(() => null)
  event.waitUntil(refresh)
  return cached || (await refresh) || Response.error()
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(VERSION)
  const cached = await cache.match(req)
  const refresh = fetch(req)
    .then((res) => {
      if (res.ok && res.type === 'basic') cache.put(req, res.clone())
      return res
    })
    .catch(() => null)
  event.waitUntil(refresh)
  return cached || (await refresh) || Response.error()
}
