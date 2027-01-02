// この Service Worker は root に置く（既定のスコープは置いたフォルダ。js/ に入れると /js/ 配下しか扱えなくなるため）
// 締切トラッカー用 Service Worker
// 目的：初回アクセス後は電波が悪い/圏外でもアプリを開けるようにする。
// データそのものはlocalStorageにあるので、ここではアプリの「殻」だけキャッシュする。
//
// キャッシュ名を変えると古いキャッシュは自動で破棄される。
// ここは `dev` のまま手で更新しない。Worker から配信する web/ は、ビルド（scripts/build.mjs）が内容のハッシュに書き換える（版が変わると切り替わる）。
const CACHE_NAME = "deadline-tracker-dev";
const CORE_FILES = [
  "./",
  "./js/app-calc.js",
  "./js/webclass-import.js",
  "./js/timetable-calc.js",
  "./js/app-store.js",
  "./js/app-ics.js",
  "./js/app-view.js",
  "./js/app-select.js",
  "./js/app-timepick.js",
  "./js/app-datepick.js",
  "./js/app-items.js",
  "./js/app-list.js",
  "./js/app-calendar.js",
  "./js/app-timetable.js",
  "./js/app-sync.js",
  "./js/app-settings.js",
  "./js/app-webclass.js",
  "./js/app-ai.js",
  "./js/app-dialog.js",
  "./js/app-fx.js",
  "./js/app.js",
  "./js/theme-boot.js",
  "./css/styles.css",
  "./manifest.webmanifest",
  "./assets/icon-192.png",
  "./assets/icon-512.png",
  // 付箋・背景の画像素材（オフラインでも同じ見た目で開けるように）
  "./assets/texture/paper-grain.webp",
  "./assets/texture/tape-mask.webp",
  "./assets/texture/washi-kaki.webp",
  "./assets/texture/washi-dark.webp"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_FILES))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        // このアプリの古いキャッシュだけを消す（同じオリジンの他のアプリのキャッシュは残す）
        names.filter((n) => n.startsWith("deadline-tracker-") && n !== CACHE_NAME).map((n) => caches.delete(n))
      )
    )
  );
  self.clients.claim();
});

// 方針：まずネットワークを試し、取れなければキャッシュ、それも無ければ諦める。
// アプリ自身が「最新版かどうか」をfetchで確認する仕組みを持っているため、
// Service Workerはキャッシュ優先にせず、常に最新を優先しつつオフライン時だけ助ける。
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== location.origin) return; // 外部リソース（フォント等）には関与しない
  // Worker の API（締切データそのもの）と購読用 .ics は、保存も古い内容の返却もしない（個人情報を端末のキャッシュに残さないため）
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ics/")) return;

  const isNavigate = event.request.mode === "navigate";
  const rootUrl = location.href ? new URL("./", location.href).href : url.origin + "/";
  const rootPath = new URL(rootUrl).pathname;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        // 正常（200）・未転送・非 Range の応答だけを保存する（206 Partial Content で cache.put が例外になること、
        // Cloudflare の /index.html → / 転送済みの応答を保存してオフライン画面移動が壊れることを防ぐ: #247・#268）。
        // クエリ付きのURLはクエリを外して1件に上書きする。容量超過等の保存失敗は握りつぶして応答を壊さない
        const isRange = !!(event.request.headers && typeof event.request.headers.get === "function" && event.request.headers.get("range"));
        if (res.status === 200 && !res.redirected && !isRange) {
          const copy = res.clone();
          const key = url.origin + url.pathname;
          // 保存が終わる前に Service Worker が止められないよう、待ってもらう
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(key, copy)).catch(() => {}));
        }
        return res;
      })
      // オフライン時は、?export=all などクエリ付きで開かれても同じページを返す。
      // 古いホーム画面アイコン（start_url が /index.html）からの起動でも開けるよう、
      // 画面移動で一致しない・または転送済み応答しか無い場合は保存済みの "./" を返す。
      // 一度も開いていない別ページなどキャッシュにも無いときは、真っ白にせず理由を出す
      .catch(async () => {
        const hit = await caches.match(event.request, { ignoreSearch: true });
        if (hit && !(isNavigate && hit.redirected)) return hit;
        if (isNavigate && (url.pathname === rootPath || url.pathname === rootPath + "index.html")) {
          const shell = await caches.match(new Request(rootUrl));
          if (shell && !shell.redirected) return shell;
        }
        return new Response(
          "オフラインのため開けません。電波のある場所で一度開くと、次からはオフラインでも使えます。",
          { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } }
        );
      })
  );
});
