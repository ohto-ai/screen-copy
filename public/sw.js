/**
 * ScreenCopy Service Worker
 *
 * 只做两件事：让应用可安装、并在断网时仍能打开界面外壳。
 * 信令（/ws）、TURN 凭证（/turn-creds）和管理 API（/admin/*）永不缓存。
 */
const CACHE = "screencopy-v2";
const SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // 单个资源失败（如图标暂不可用）不应阻塞整个安装流程
    await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // 实时信令、临时凭证、管理接口：直接走网络，不经过缓存
  if (url.pathname.startsWith("/ws") ||
      url.pathname.startsWith("/turn-creds") ||
      url.pathname.startsWith("/admin")) {
    return;
  }

  // 页面导航：网络优先（保证部署后立即拿到新版本），断网时回退到缓存外壳
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) {
          const cache = await caches.open(CACHE);
          cache.put("/index.html", res.clone()).catch(() => {});
        }
        return res;
      } catch {
        return (await caches.match("/index.html")) || Response.error();
      }
    })());
    return;
  }

  // 静态资源：缓存优先，后台顺带更新
  event.respondWith((async () => {
    const hit = await caches.match(req);
    if (hit) {
      fetch(req).then((res) => {
        if (res.ok) {
          caches.open(CACHE).then((cache) => cache.put(req, res.clone())).catch(() => {});
        }
      }).catch(() => {});
      return hit;
    }
    try {
      const res = await fetch(req);
      if (res.ok) {
        const cache = await caches.open(CACHE);
        cache.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch {
      return Response.error();
    }
  })());
});
