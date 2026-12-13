self.addEventListener("push", event => {
  event.waitUntil(self.registration.showNotification("Holla Back", {
    body: "A new video is waiting.",
    icon: "/icon-192.png",
    tag: "holla-new-video",
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const destination = new URL("/#new", self.location.origin);
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const window = windows.find(client => new URL(client.url).origin === destination.origin);
    if (window) {
      const navigated = await window.navigate(destination.href).catch(() => null);
      if (navigated) return navigated.focus();
    }
    return self.clients.openWindow(destination.href);
  })());
});
