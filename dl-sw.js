/* AppSeller download service worker.
   Tap Download -> this worker streams the APK straight into Chrome's own
   download manager (native Chrome progress bar / notification), exactly like
   a normal file download. No in-page speed/timer box.
   The APK is stored in Firestore as base64 chunks; we fetch chunks with a
   parallel prefetch window and write them out in order. */
var FS = "https://firestore.googleapis.com/v1/projects/applo-hamza786/databases/(default)/documents";
var WINDOW = 12; /* chunks fetched ahead in parallel */

self.addEventListener("install", function (e) { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

function fsVal(v) {
  if (!v) return "";
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.integerValue !== undefined) return parseInt(v.integerValue, 10);
  return "";
}
function fsFields(d) {
  var o = {}, f = (d && d.fields) || {};
  for (var k in f) o[k] = fsVal(f[k]);
  return o;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function fsGet(path) {
  var r = await fetch(FS + path, { cache: "no-store" });
  if (!r.ok) throw new Error("get " + r.status);
  return fsFields(await r.json());
}
async function fetchChunk(listingId, idx) {
  var lastErr = null;
  for (var t = 0; t < 6; t++) {
    try {
      var ch = await fsGet("/apps/" + encodeURIComponent(listingId) + "/chunks/" + idx);
      if (!ch.data) throw new Error("empty chunk");
      var bin = atob(ch.data), u = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      return u;
    } catch (e) {
      lastErr = e;
      await sleep(500 * (t + 1) + Math.random() * 400);
    }
  }
  throw lastErr || new Error("chunk failed");
}

async function handleDownload(url) {
  var listingId = url.searchParams.get("id") || "";
  var nameParam = url.searchParams.get("name") || "";
  if (!/^[A-Za-z0-9._-]+$/.test(listingId)) {
    return new Response("Bad download link", { status: 400 });
  }
  var doc = await fsGet("/apps/" + encodeURIComponent(listingId));
  var total = parseInt(doc.chunks, 10);
  if (!total) return new Response("App abhi complete upload nahi hui", { status: 404 });
  var size = parseInt(doc.size, 10) || 0;
  var fileName = doc.fileName || nameParam || "app.apk";
  if (!/\.apk$/i.test(fileName)) fileName += ".apk";

  var pending = {};       /* idx -> Promise<Uint8Array> */
  var nextFetch = 0, nextSend = 0, cancelled = false;
  function fillWindow() {
    while (!cancelled && nextFetch < total && nextFetch < nextSend + WINDOW) {
      (function (idx) { pending[idx] = fetchChunk(listingId, idx); })(nextFetch);
      nextFetch++;
    }
  }
  var stream = new ReadableStream({
    start: function () { fillWindow(); },
    pull: async function (controller) {
      if (nextSend >= total) { controller.close(); return; }
      fillWindow();
      try {
        var bytes = await pending[nextSend];
        delete pending[nextSend];
        nextSend++;
        fillWindow();
        controller.enqueue(bytes);
        if (nextSend >= total) controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
    cancel: function () { cancelled = true; pending = {}; }
  });

  var headers = {
    "Content-Type": "application/vnd.android.package-archive",
    "Content-Disposition": "attachment; filename=\"" + fileName.replace(/["\\]/g, "") +
      "\"; filename*=UTF-8''" + encodeURIComponent(fileName),
    "Cache-Control": "no-store"
  };
  if (size > 0) headers["Content-Length"] = String(size);
  return new Response(stream, { status: 200, headers: headers });
}

self.addEventListener("fetch", function (e) {
  var url;
  try { url = new URL(e.request.url); } catch (err) { return; }
  if (url.origin === self.location.origin && /\/dl-download$/.test(url.pathname)) {
    e.respondWith(handleDownload(url).catch(function () {
      return new Response("Download ruk gaya — dobara try karo", { status: 502 });
    }));
  }
  /* everything else: normal network, untouched */
});
