const FALLBACK_ROUTE = "/tasks";
const FALLBACK_TITLE = "Awesomic";
const FALLBACK_BODY = "Your task has an update.";
const DECLARATIVE_WEB_PUSH_MAGIC = 8030;

function safeRoute(value) {
  if (typeof value !== "string") return FALLBACK_ROUTE;
  try {
    decodeURIComponent(value);
    const target = new URL(value, self.location.origin);
    return target.origin === self.location.origin ? `${target.pathname}${target.search}${target.hash}` : FALLBACK_ROUTE;
  } catch {
    return FALLBACK_ROUTE;
  }
}

function notificationDetails(event) {
  try {
    const raw = event.data ? event.data.json() : null;
    const declarative =
      raw?.web_push === DECLARATIVE_WEB_PUSH_MAGIC && raw.notification && typeof raw.notification === "object"
        ? raw.notification
        : null;
    const titleValue = declarative?.title ?? raw?.title;
    const bodyValue = declarative?.body ?? raw?.body;
    const routeValue = declarative?.navigate ?? raw?.route;
    const title = typeof titleValue === "string" && titleValue.trim() ? titleValue : FALLBACK_TITLE;
    const body = typeof bodyValue === "string" && bodyValue.trim() ? bodyValue : FALLBACK_BODY;
    const tagValue = declarative?.tag ?? raw?.tag;
    const tag = typeof tagValue === "string" && tagValue.length <= 128 ? tagValue : undefined;
    return { title, options: { body, ...(tag ? { tag } : {}), data: { route: safeRoute(routeValue) } } };
  } catch {
    return { title: FALLBACK_TITLE, options: { body: FALLBACK_BODY, data: { route: FALLBACK_ROUTE } } };
  }
}

self.addEventListener("push", (event) => {
  const { title, options } = notificationDetails(event);
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const route = safeRoute(event.notification.data?.route);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const client = clients[0];
      if (client) {
        await client.focus();
        client.postMessage({ type: "web-push-click", route });
        return;
      }
      await self.clients.openWindow(route);
    }),
  );
});
