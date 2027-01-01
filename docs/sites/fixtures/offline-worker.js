const cacheName = "shia-inspection-v1";
const report = new URL("offline-report.html", self.location.href).href;

self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("message", event => {
  if (event.data !== "save report") return;
  event.waitUntil((async () => {
    const response = await fetch(new URL("offline-seed.html", self.location.href).href);
    if (!response.ok) throw new Error("Report source unavailable");
    const cache = await caches.open(cacheName);
    await cache.put(report, response);
    event.source.postMessage("report saved");
  })());
});

self.addEventListener("fetch", event => {
  if (event.request.url !== report) return;
  event.respondWith(caches.open(cacheName).then(cache => cache.match(report)));
});
