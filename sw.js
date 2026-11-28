const CACHE = "study-duel-v5";
const SUPABASE_SDK_URL = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
const FILES = [
    "./",
    "./index.html",
    "./style.css",
    "./app.js",
    "./config.js",
    "./manifest.webmanifest",
    "./icon.svg"
];

self.addEventListener("install", event => {
    event.waitUntil(
        caches.open(CACHE)
            .then(cache => cache.addAll(FILES))
            .then(async () => {
                // Cache only the static SDK script for offline app startup; API/auth
                // requests go to the Supabase project origin and are never cached.
                try {
                    const request = new Request(SUPABASE_SDK_URL, { mode: "no-cors", credentials: "omit" });
                    const response = await fetch(request);
                    if (response.ok || response.type === "opaque") {
                        await caches.open(CACHE).then(cache => cache.put(request, response));
                    }
                } catch {
                    // Keep the service worker installable if the CDN is temporarily unavailable.
                }
            })
            .then(() => self.skipWaiting())
    );
});

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter(key => key.startsWith("study-duel-") && key !== CACHE)
            .map(key => caches.delete(key)));
        await self.clients.claim();
    })());
});

self.addEventListener("fetch", event => {
    const request = event.request;
    const url = new URL(request.url);
    const scopeUrl = new URL(self.registration.scope);
    if (request.method !== "GET") return;

    if (url.href === SUPABASE_SDK_URL) {
        event.respondWith((async () => {
            const cache = await caches.open(CACHE);
            const cached = await cache.match(request);
            try {
                const response = await fetch(request);
                if (response.ok || response.type === "opaque") {
                    await cache.put(request, response.clone());
                }
                return response;
            } catch {
                return cached || Response.error();
            }
        })());
        return;
    }

    if (url.origin !== self.location.origin || !url.pathname.startsWith(scopeUrl.pathname)) return;

    if (request.mode === "navigate") {
        event.respondWith((async () => {
            const cache = await caches.open(CACHE);
            try {
                const response = await fetch(request);
                if (response.ok) await cache.put(request, response.clone());
                return response;
            } catch {
                return await cache.match(request) ||
                    await cache.match(new URL("./index.html", scopeUrl).href) ||
                    Response.error();
            }
        })());
        return;
    }

    event.respondWith((async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
            const response = await fetch(request);
            if (response.ok) await cache.put(request, response.clone());
            return response;
        } catch {
            return Response.error();
        }
    })());
});

self.addEventListener("push", event => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch {
        payload = {};
    }

    const title = typeof payload.title === "string" && payload.title.length <= 80
        ? payload.title : "Study Duel";
    const body = typeof payload.body === "string" && payload.body.length <= 180
        ? payload.body : "Your partner updated their study timer.";
    const eventId = typeof payload.eventId === "string" && /^[\w-]{1,80}$/.test(payload.eventId)
        ? payload.eventId : undefined;
    const appUrl = new URL("./", self.registration.scope).href;

    event.waitUntil(self.registration.showNotification(title, {
        body,
        icon: new URL("./icon.svg", self.registration.scope).href,
        badge: new URL("./icon.svg", self.registration.scope).href,
        tag: eventId ? `study-duel-${eventId}` : "study-duel-partner-update",
        renotify: false,
        data: { url: appUrl }
    }));
});

self.addEventListener("notificationclick", event => {
    event.notification.close();
    const scopeUrl = new URL(self.registration.scope);
    const requestedUrl = new URL(event.notification.data?.url || "./", scopeUrl);
    const targetUrl = requestedUrl.origin === scopeUrl.origin &&
        requestedUrl.pathname.startsWith(scopeUrl.pathname)
        ? requestedUrl.href
        : scopeUrl.href;

    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const client of windows) {
            if (new URL(client.url).origin === scopeUrl.origin &&
                new URL(client.url).pathname.startsWith(scopeUrl.pathname)) {
                await client.focus();
                if ("navigate" in client && client.url !== targetUrl) await client.navigate(targetUrl);
                return;
            }
        }
        await self.clients.openWindow(targetUrl);
    })());
});
