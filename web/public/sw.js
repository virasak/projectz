const CACHE = "agent-pm-shell-v5";
const SHELL = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon.svg"];
const BYPASS = /^\/(api|mcp|webhooks|ws|media|manual|slides)(\/|$)/;
const OFFLINE_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>Offline — Agent PM</title></head><body><main><h1>You are offline</h1><p>Check your connection and try reloading.</p></main></body></html>';
const SAFE_RELATIVE_URL = /^\/(?![/\\])/;

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function sanitizeNotificationUrl(rawUrl, fallback = "/") {
  if (
    typeof rawUrl === "string" &&
    rawUrl.length > 0 &&
    rawUrl.length <= 512 &&
    !hasControlChar(rawUrl) &&
    SAFE_RELATIVE_URL.test(rawUrl)
  ) {
    return rawUrl;
  }
  return fallback;
}

function isSameOriginClient(client) {
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function parsePushPayload(data) {
  if (!data) return {};
  if (typeof data.json === "function") {
    try {
      const parsed = data.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      if (typeof data.text === "function") {
        try {
          const text = data.text();
          if (typeof text === "string") {
            return { body: text };
          }
        } catch {
          return {};
        }
      }
    }
  } else if (typeof data.text === "function") {
    try {
      const text = data.text();
      if (typeof text === "string") {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          return { body: text };
        }
      }
    } catch {
      return {};
    }
  }
  return {};
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || BYPASS.test(url.pathname))
    return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          if (res.ok)
            caches
              .open(CACHE)
              .then((c) => c.put("/", copy))
              .catch(() => {});
          return res;
        })
        .catch(async () => {
          const cached = await caches.match("/");
          if (cached) return cached;
          return new Response(OFFLINE_HTML, {
            status: 503,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req)
          .then((res) => {
            if (res.ok && (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/"))) {
              const copy = res.clone();
              caches
                .open(CACHE)
                .then((c) => c.put(req, copy))
                .catch(() => {});
            }
            return res;
          })
          .catch(
            () =>
              new Response("Offline", {
                status: 503,
                statusText: "Service Unavailable",
                headers: { "Content-Type": "text/plain; charset=utf-8" },
              })
          ),
    ),
  );
});

self.addEventListener("push", (event) => {
  const raw = parsePushPayload(event.data);
  const title =
    typeof raw.title === "string" && raw.title.trim().length > 0 ? raw.title.trim() : "ProjectZ";
  const body = typeof raw.body === "string" ? raw.body : "";
  const tag =
    typeof raw.tag === "string" && raw.tag.trim().length > 0
      ? raw.tag.trim()
      : "projz:notification";
  const url = sanitizeNotificationUrl(raw.url, "/");
  const requireInteraction = Boolean(raw.requireInteraction);
  const eventId = typeof raw.eventId === "string" && raw.eventId.length > 0 ? raw.eventId : null;
  const projectId =
    typeof raw.projectId === "string" && raw.projectId.length > 0 ? raw.projectId : null;
  const projectKey =
    typeof raw.projectKey === "string" && raw.projectKey.length > 0 ? raw.projectKey : null;
  const workItemId =
    typeof raw.workItemId === "string" && raw.workItemId.length > 0 ? raw.workItemId : null;
  const itemKey = typeof raw.itemKey === "string" && raw.itemKey.length > 0 ? raw.itemKey : null;
  const category =
    raw.category === "attention" || raw.category === "state_change" || raw.category === "worker"
      ? raw.category
      : "state_change";
  const urgency =
    raw.urgency === "very-low" ||
    raw.urgency === "low" ||
    raw.urgency === "normal" ||
    raw.urgency === "high"
      ? raw.urgency
      : "normal";
  const timestamp =
    typeof raw.timestamp === "string" && raw.timestamp.length > 0
      ? raw.timestamp
      : new Date().toISOString();

  const normalizedPayload = {
    eventId: eventId ?? `sw:${tag}:${timestamp}`,
    projectId: projectId ?? projectKey ?? "unknown",
    projectKey: projectKey ?? projectId ?? "PROJZ",
    workItemId,
    itemKey,
    category,
    urgency,
    title,
    body,
    tag,
    url,
    requireInteraction,
    timestamp,
  };

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const visibleFocusedClients = clients.filter(
        (client) =>
          isSameOriginClient(client) &&
          client.visibilityState === "visible" &&
          client.focused === true
      );
      if (visibleFocusedClients.length > 0) {
        for (const client of visibleFocusedClients) {
          if (typeof client.postMessage === "function") {
            client.postMessage({ type: "PUSH_RECEIVED", payload: normalizedPayload });
          }
        }
        return;
      }
      return self.registration.showNotification(title, {
        body,
        tag,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        requireInteraction,
        data: { url, eventId: normalizedPayload.eventId, projectKey: normalizedPayload.projectKey, itemKey, category },
      });
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const safeUrl = sanitizeNotificationUrl(event.notification.data?.url, "/");
  const targetUrl = new URL(safeUrl, self.location.origin).href;

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = clients.find((entry) => isSameOriginClient(entry));
      if (client) {
        if (typeof client.navigate === "function" && client.url !== targetUrl) {
          await client.navigate(targetUrl);
        }
        if (typeof client.focus === "function") {
          await client.focus();
        }
        return;
      }
      await self.clients.openWindow(targetUrl);
    })()
  );
});
