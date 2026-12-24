// Weir browser alerts (D-282). Shows an approval alert sent by Web Push and opens its link when
// the alert is clicked. Alerts carry a title and a console path only, never payloads. Nothing is
// cached: this worker does not handle fetches.

const ICON = '/icon-192.png';

/** A same-origin console path: one leading slash, no scheme, no `//` host. */
function safePath(value) {
  if (typeof value !== 'string' || value.length > 512) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  return value;
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title =
    typeof data.title === 'string' && data.title.trim() !== '' ? data.title.slice(0, 120) : 'Weir';
  const href = safePath(data.href);
  event.waitUntil(
    self.registration.showNotification(title, {
      icon: ICON,
      badge: ICON,
      tag: href,
      data: { href },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = safePath(event.notification.data?.href);
  // The URL parser drops tabs and newlines, so `/\t/host` would become `//host`: check the origin.
  const parsed = new URL(href, self.location.origin);
  const target =
    parsed.origin === self.location.origin ? parsed : new URL('/', self.location.origin);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin !== target.origin) continue;
        await client.focus();
        if ('navigate' in client) await client.navigate(target.href);
        return;
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});
