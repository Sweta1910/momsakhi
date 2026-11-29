/* MomSakhi push worker (FCM). Shows "new post" notifications sent by the
 * sender script (state/momsakhi/bin/pushnewpost.py) and opens the post on tap.
 * Registered by backend.js only after a mom turns on "New post notifications".
 * Separate scope from sw.js, so the app-shell cache is untouched. */
importScripts("https://www.gstatic.com/firebasejs/10.4.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.4.0/firebase-messaging-compat.js");
firebase.initializeApp({
  apiKey: "AIzaSyADm5t223W8GYug5-PimWs_y3A-wyjAiPs",
  authDomain: "aangan-6a58c.firebaseapp.com",
  projectId: "aangan-6a58c",
  storageBucket: "aangan-6a58c.firebasestorage.app",
  messagingSenderId: "566884559911",
  appId: "1:566884559911:web:99c914234a9eba96eeb202"
});
var messaging = firebase.messaging();
// Data-only messages: we build the notification ourselves so the click URL is ours.
messaging.onBackgroundMessage(function (payload) {
  var d = payload.data || {};
  return self.registration.showNotification(d.title || "New post on MomSakhi", {
    body: d.body || "",
    icon: "icons/icon-192.png",
    tag: d.postId ? "post-" + d.postId : "momsakhi-post",
    data: { url: d.url || "./" }
  });
});
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || "./", self.location.href).href;
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (cs) {
    for (var i = 0; i < cs.length; i++) { if ("focus" in cs[i]) { cs[i].navigate(url); return cs[i].focus(); } }
    return clients.openWindow(url);
  }));
});
