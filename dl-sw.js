/* AppSeller: purana download service worker band kar diya gaya hai.
   Bari APK (216 MB) par is se Chrome download fail ho jata tha.
   Ye version khud ko unregister kar deta hai taaki purana worker hat jaye. */
self.addEventListener("install", function (e) { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil(self.clients.claim().then(function () { return self.registration.unregister(); }));
});
