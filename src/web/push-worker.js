self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); } catch { return; }
  if (typeof message?.body !== 'string' || typeof message.tag !== 'string') return;

  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await self.registration.showNotification('Codex Pocket', {
      body: message.body,
      tag: message.tag,
      icon: '/icon-192.png',
      silent: tabs.some(tab => tab.visibilityState === 'visible'),
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (tabs[0]) await tabs[0].focus();
    else await self.clients.openWindow('/');
  })());
});
