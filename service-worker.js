// Service worker for background sync of queued payment requests.
// Preserves the Idempotency-Key header so retried requests stay stable.

const QUEUE_NAME = 'payment-request-queue';
const SYNC_TAG = 'payment-sync';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function replayQueuedRequests() {
  const cache = await caches.open(QUEUE_NAME);
  const requests = await cache.keys();

  for (const request of requests) {
    const cached = await cache.match(request);
    if (!cached) continue;

    const headers = new Headers(cached.headers);
    const idempotencyKey = headers.get('Idempotency-Key');
    if (idempotencyKey) {
      headers.set('Idempotency-Key', idempotencyKey);
    }

    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers,
        body: await cached.clone().text(),
      });

      if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) {
        await cache.delete(request);
      }
    } catch (err) {
      // Network still unavailable; keep the request queued for the next sync.
    }
  }
}

self.addEventListener('sync', (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(replayQueuedRequests());
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'POST') return;

  const idempotencyKey = request.headers.get('Idempotency-Key');
  if (!idempotencyKey) return;

  event.respondWith(
    fetch(request.clone()).catch(async () => {
      const cache = await caches.open(QUEUE_NAME);
      await cache.put(request, request.clone());
      if (self.registration && self.registration.sync) {
        await self.registration.sync.register(SYNC_TAG);
      }
      return new Response(JSON.stringify({ queued: true }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    })
  );
});
