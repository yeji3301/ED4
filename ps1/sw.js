// 실행 프로그램 파일을 기기에 캐시 (게임 파일은 기기 저장소에 따로 있음)
const CACHE = "ps1-v7";
const CORE = ["data/loader.js", "data/emulator.min.js", "data/emulator.min.css", "data/version.json", "data/localization/ko-KO.json",
  "data/cores/pcsx_rearmed-wasm.data", "data/cores/reports/pcsx_rearmed.json", "data/compression/extractzip.js", "data/compression/extract7z.js"];
const FILES = ["./", "index.html", "manifest.webmanifest", "vcdiff.js", "xz.js", "ppf.js", "icon-180.png", "icon-192.png", "icon-512.png", ...CORE];
const ENGINE = /\/data\//;
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("ps1-") && k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
function fromNet(req, fresh) {
  return fetch(req, fresh ? { cache: "no-cache" } : undefined).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return r;
  });
}
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (ENGINE.test(url.pathname)) {
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fromNet(e.request)).catch(() => fromNet(e.request)));
    return;
  }
  e.respondWith(fromNet(e.request, true).catch(() => caches.match(e.request, { ignoreSearch: true }).then(hit => hit || Response.error())));
});
