// web/backend.js
// Thin wrapper over Firebase (Auth + Firestore). When window.FIREBASE_CONFIG is
// filled in, Backend.ready resolves with isReal = true and every hook below talks
// to Firestore; otherwise (or if the SDK fails to load) the app stays in demo mode.
//
// Design notes (2026-10-08 hardening):
// - Every write returns the raw Firebase promise so app.js can .catch it and show
//   the mom a toast; nothing here swallows errors silently.
// - Firestore addDoc/setDoc REJECT documents containing `undefined`, so every
//   field is coerced to a safe default before writing (anon is always a boolean).
// - Popup sign-in is blocked on many mobile browsers / in-app webviews, so a few
//   specific popup failures fall back to signInWithRedirect; app.js picks the
//   result up on the next load via Backend.getRedirectResult().
// - replyCount is bumped with increment(1) AFTER the reply is written. It is a
//   best-effort counter: a failed bump never fails the reply itself.
// - Snapshot listeners take an error callback; an onSnapshot error ends the
//   listener for good, so app.js only starts listening once a user is signed in
//   (rules require auth for reads) and re-subscribes after the next sign-in.
(function() {
  window.Backend = {
    isReal: false,
    ready: null,
    user: null,
    // hooks
    signInWithGoogle: null,
    getRedirectResult: null,
    signOut: null,
    onAuth: null,
    getProfile: null,
    saveProfile: null,
    addPost: null,
    addReply: null,
    addReport: null,
    listenPosts: null,
    listenReplies: null,
    checkModerator: null,
    listenReports: null,
    deleteReport: null,
    getPost: null,
    removePost: null,
    deletePost: null,
    deleteReply: null,
    newId: null,
    // Her private lists (/userPrivate/{uid}) and "did I write this anonymous post?"
    keepPrivate: null,
    wroteAnon: null,
    setReaction: null,
    listenMyReactions: null,
    addFeedback: null,
    listenFeedback: null,
    checkMember: null,
    getInvite: null,
    redeemInvite: null,
    createInvite: null,
    listenInvites: null,
    disableInvite: null,
    deleteInvite: null,
    updateInviteSeats: null,
    requestInvite: null,
    listenWaitlist: null,
    deleteWaitlist: null,
    listenMembers: null,
    listenProfiles: null,
    listenMyNearby: null,
    listenNearby: null,
    setNearby: null,
    // Hellos and private chat (2026-12-28), see firestore.rules
    chatId: null,
    listenHellos: null,
    listenChats: null,
    listenChatPrivate: null,
    listenMessages: null,
    sayHi: null,
    sendMessage: null,
    setChatPrivate: null,
    reportChat: null,
    getMessages: null,
    // New-post push (2026-11-28): enablePush(uid) asks permission, gets an FCM
    // token, saves users/{uid} {fcmTokens:[token], notifyNewPosts:true};
    // disablePush(uid) deletes the token and sets notifyNewPosts:false.
    enablePush: null,
    disablePush: null,
    getPushPref: null
  };

  // Popup failures that mean "this browser can't do popups", not "the mom said no".
  // 2026-10-27: Removed REDIRECT_FALLBACK_CODES. Cross-origin redirect is dead
  // on modern mobile browsers due to 3rd-party cookie blocking. Let errors bubble
  // up to app.js instead so the webview warning card can be shown.

  function str(v, fallback) { return (typeof v === "string") ? v : (v == null ? fallback : String(v)); }
  // JSON round-trip drops undefined values (Firestore rejects them) and functions.
  function plain(obj) { return JSON.parse(JSON.stringify(obj || {})); }
  // Pure so tests can call it with fake location objects (Backend._useEmulators).
  function useEmulators(loc) {
    if (!loc) return false;
    var host = loc.hostname;
    if (host !== "localhost" && host !== "127.0.0.1") return false;
    return /(^\?|&)emu=1(&|$)/.test(loc.search || "");
  }
  Backend._useEmulators = useEmulators;

  // ---- Post / reply payloads (pure, so tests can call them without Firebase).
  // 2026-10-12 anonymity fix: an ANONYMOUS post or reply carries NO uid (and no
  // other per-mom id) in the publicly readable doc -- otherwise any signed-in mom
  // could link "Anonymous mom" posts to the same account's named posts. Who wrote
  // it lives only in the moderator-only /postAuthors record (see authorRecord and
  // firestore.rules). Named posts keep uid, as before. `ts` is serverTimestamp().
  function postPayload(uid, authorName, isAnon, circle, title, body, meta, hue, intent, ts, photo) {
    var anon = !!isAnon;
    var data = {
      author: anon ? null : str(authorName, "Mom"),
      anon: anon,
      circle: (circle && typeof circle === "string" && circle.trim()) ? circle.trim() : null,
      title: str(title, ""),
      body: str(body, ""),
      meta: str(meta, "Mom"),
      hue: str(hue, "teal"),
      createdAt: ts,
      replyCount: 0
    };
    if (!anon) data.uid = uid;
    // Post type: "advice" is a Question, "vent" a Vent, "experience" an Experience
    // (shown in the Moms' tips feed). No intent = an untyped post, read as a Question.
    if (intent === "vent" || intent === "advice" || intent === "experience") data.intent = intent;
    // 2026-10-31 fix: an attached photo was never written (it only lived on the
    // optimistic local copy, so it vanished on the next snapshot). It now rides
    // on the post as a downscaled JPEG data URL (app.js PHOTO_MAX; rules check it).
    if (typeof photo === "string" && photo.indexOf("data:image/jpeg;base64,") === 0) data.photo = photo;
    return data;
  }
  function replyPayload(uid, authorName, isAnon, body, hue, ts) {
    var anon = !!isAnon;
    var data = {
      author: anon ? null : str(authorName, "Mom"),
      anon: anon,
      body: str(body, ""),
      hue: str(hue, "teal"),
      createdAt: ts
    };
    if (!anon) data.uid = uid;
    return data;
  }
  // The private "who wrote this anonymous post/reply" note: exactly these keys.
  function authorRecord(uid, ts) { return { uid: uid, createdAt: ts }; }
  // lists {blocked, hidden, saved} with [list, item, on] changes applied.
  Backend.keptApply = function(lists, changes) {
    var out = {};
    ["blocked", "hidden", "saved"].forEach(function(k) { out[k] = ((lists && lists[k]) || []).slice(); });
    changes.forEach(function(c) {
      out[c[0]] = out[c[0]].filter(function(x) { return x !== c[1]; });
      if (c[2]) out[c[0]].push(c[1]);
    });
    return out;
  };
  // Is what the server has what she is sending now?
  Backend.sameWords = function(a, b) {
    return !!a.anon === !!b.anon && ["title", "body", "circle", "photo", "intent"].every(function(k) { return (a[k] || "") === (b[k] || ""); });
  };
  Backend._postPayload = postPayload;
  Backend._replyPayload = replyPayload;
  Backend._authorRecord = authorRecord;

  if (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey && window.FIREBASE_CONFIG.apiKey.indexOf("PASTE") === -1) {

    // ---- MomSakhi Android app bridge (v6). The app injects window.MomSakhiApp (a
    // WebMessageListener limited to our origins); requests are {t, id}, replies
    // {t, id, ok, ...}. In a normal browser MomSakhiApp is undefined: nothing changes.
    var nativeWaiting = {}, nativeSeq = 0;
    Backend.inApp = !!(window.MomSakhiApp && window.MomSakhiApp.postMessage);
    if (Backend.inApp) {
      window.MomSakhiApp.onmessage = function(ev) {
        var r; try { r = JSON.parse(ev.data); } catch (_) { return; }
        var w = nativeWaiting[r.id]; if (!w) return;
        delete nativeWaiting[r.id];
        if (r.ok) w.res(r); else w.rej(new Error(r.error || "The app could not do that"));
      };
    }
    function nativeCall(t) {
      return new Promise(function(res, rej) {
        var id = ++nativeSeq;
        nativeWaiting[id] = { res: res, rej: rej };
        window.MomSakhiApp.postMessage(JSON.stringify({ t: t, id: id }));
      });
    }

    Backend.ready = Promise.all([
      import("https://www.gstatic.com/firebasejs/10.4.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/10.4.0/firebase-auth.js"),
      import("https://www.gstatic.com/firebasejs/10.4.0/firebase-firestore.js")
    ]).then(function(modules) {
      var app = modules[0].initializeApp(window.FIREBASE_CONFIG);
      var auth = modules[1].getAuth(app);
      // i_7d4d39: the default streaming channel went silent after the first snapshot
      // in ~half of sessions (no error), freezing the feed until a full restart.
      // Long-polling delivered every new post in ~0.35 s in the same live test.
      var db = modules[2].initializeFirestore(app, { experimentalForceLongPolling: true });

      // Local test hook: point at the Firebase Local Emulator Suite (fake Google
      // accounts, same firestore.rules) ONLY on localhost/127.0.0.1 AND with ?emu=1.
      // The live site (momsakhi.com) can never satisfy the hostname check.
      if (useEmulators(window.location)) {
        modules[1].connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
        modules[2].connectFirestoreEmulator(db, "127.0.0.1", 8080);
        Backend.usingEmulators = true;
      }

      Backend.isReal = true;
      Backend._auth = auth;
      Backend._db = db;

      var signInWithPopup = modules[1].signInWithPopup;
      var signInWithRedirect = modules[1].signInWithRedirect;
      var fbGetRedirectResult = modules[1].getRedirectResult;
      var GoogleAuthProvider = modules[1].GoogleAuthProvider;
      var fbSignOut = modules[1].signOut;
      var onAuthStateChanged = modules[1].onAuthStateChanged;
      var doc = modules[2].doc, getDoc = modules[2].getDoc, setDoc = modules[2].setDoc,
          updateDoc = modules[2].updateDoc, increment = modules[2].increment,
          collection = modules[2].collection, addDoc = modules[2].addDoc, deleteDoc = modules[2].deleteDoc,
          getDocs = modules[2].getDocs, writeBatch = modules[2].writeBatch, where = modules[2].where,
          serverTimestamp = modules[2].serverTimestamp, query = modules[2].query,
          runTransaction = modules[2].runTransaction,
          orderBy = modules[2].orderBy, onSnapshot = modules[2].onSnapshot, limit = modules[2].limit;

      // Resolves with the UserCredential (popup). Rejects for every failure.
      // 2026-10-27: Removed signInWithRedirect fallback. Cross-origin redirect is
      // dead on modern mobile browsers due to 3rd-party cookie blocking, causing
      // silent loops. Instead, let errors bubble up to app.js to show the
      // in-app browser card or instruct the user to retry/allow popups.
      // onPickerDone (optional) fires once the native account picker has handed back a
      // token, i.e. when the user is done choosing (i_63eb2b): the caller's timeout
      // must not run while she is still in Google's sheets.
      Backend.signInWithGoogle = function(onPickerDone) {
        // Inside the MomSakhi Android app (v6, a WebView): Google blocks its sign-in
        // page in WebViews, so the app signs in natively (Credential Manager) and
        // hands over the Google ID token.
        if (Backend.inApp) {
          return nativeCall("signin").then(function(r) {
            if (onPickerDone) onPickerDone();
            return modules[1].signInWithCredential(auth, GoogleAuthProvider.credential(r.idToken));
          });
        }
        var provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });
        return signInWithPopup(auth, provider);
      };

      // Null when the page wasn't opened by a sign-in redirect.
      Backend.getRedirectResult = function() {
        return fbGetRedirectResult(auth);
      };

      Backend.signOut = function() {
        if (Backend.inApp) nativeCall("signout").catch(function() {});
        return fbSignOut(auth);
      };

      Backend.onAuth = function(cb) {
        return onAuthStateChanged(auth, cb);
      };

      Backend.getProfile = function(uid) {
        return getDoc(doc(db, "profiles", uid)).then(function(snap) {
          return snap.exists() ? snap.data() : null;
        });
      };

      // nearby (optional): her new Nearby entry, or null to drop it. If she is in
      // Nearby, that moves in the SAME transaction as the profile, so other moms never
      // see an old city or name; if she is not, nothing is created.
      Backend.saveProfile = function(uid, profile, nearby) {
        var ref = doc(db, "profiles", uid);
        if (nearby === undefined) return setDoc(ref, plain(profile), { merge: true });
        var mine = doc(db, "nearby", uid);
        return runTransaction(db, function(tx) {
          return tx.get(mine).then(function(snap) {
            tx.set(ref, plain(profile), { merge: true });
            if (!snap.exists()) return;
            if (nearby) tx.set(mine, nearbyDoc(nearby)); else tx.delete(mine);
          });
        });
      };

      // ---- Nearby (city only). /nearby/{uid} exists ONLY while she is opted in and
      // holds exactly these keys. Never put anything here that also appears on an
      // anonymous post (see the /nearby note in firestore.rules).
      function nearbyDoc(e) {
        return { nickname: str(e.nickname, "Mom"), city: str(e.city, ""), cityKey: str(e.cityKey, ""), createdAt: serverTimestamp() };
      }
      // On (entry) / off (null). A transaction, not setDoc/deleteDoc: it resolves only
      // when the server has it and fails when offline, instead of queueing silently.
      Backend.setNearby = function(uid, entry) {
        var ref = doc(db, "nearby", uid);
        return runTransaction(db, function(tx) {
          if (entry) tx.set(ref, nearbyDoc(entry)); else tx.delete(ref);
          return Promise.resolve();
        });
      };
      // Both listeners skip cache-only snapshots, so "off" and "nobody here" are only
      // ever said once the server has said so.
      Backend.listenMyNearby = function(uid, cb, onError) {
        return onSnapshot(doc(db, "nearby", uid), { includeMetadataChanges: true }, function(snap) {
          if (!snap.metadata.fromCache) cb(snap.exists() ? snap.data() : null);
        }, onError);
      };
      Backend.listenNearby = function(cityKey, cb, onError) {
        var q = query(collection(db, "nearby"), where("cityKey", "==", cityKey), limit(200));
        return onSnapshot(q, { includeMetadataChanges: true }, function(snap) {
          if (snap.metadata.fromCache) return;
          var moms = [];
          snap.forEach(function(d) { var m = d.data(); moms.push({ id: d.id, nickname: m.nickname, city: m.city }); });
          cb(moms);
        }, onError);
      };

      // Named posts: one addDoc carrying uid. Anonymous posts: ONE batch writes the
      // uid-free post AND /postAuthors/{postId} {uid}; rules accept each half only
      // alongside the other, so an anon post always has a (private) author record
      // and nobody can claim someone else's post. Resolves with the post's ref.
      // Both sends are transactions: offline they fail and say so, instead of queueing
      // and going out later by themselves. `id` stays the same for every try of one
      // draft; rules refuse a second create. A try that had landed counts as sent only if
      // it says the same.
      Backend.newId = function() { return doc(collection(db, "posts")).id; };
      function sendOnce(ref, data, write) {
        return runTransaction(db, function(tx) { write(tx); return Promise.resolve(); }).then(function() { return ref; }, function(e) {
          return getDoc(ref).catch(function() { throw e; }).then(function(s) {
            if (!s.exists() || !Backend.sameWords(s.data(), data)) throw e;
            return ref;
          });
        });
      }
      // Did that try get through? What the server has under its id, or null. A transaction
      // reads from the server only, never the cache, and offline it fails. Ended by its own
      // error, so that it writes nothing.
      Backend.sentCopy = function(postId, id) {
        var ref = postId ? doc(db, "posts", postId, "replies", id) : doc(db, "posts", id), got;
        return runTransaction(db, function(tx) {
          return tx.get(ref).then(function(s) { got = s; throw new Error("read only"); });
        }).catch(function(e) { if (!got) throw e; return got.exists() ? got.data() : null; });
      };
      Backend.addPost = function(uid, authorName, isAnon, circle, title, body, meta, hue, intent, photo, id) {
        var data = postPayload(uid, authorName, isAnon, circle, title, body, meta, hue, intent, serverTimestamp(), photo);
        var postRef = doc(db, "posts", id || Backend.newId());
        return sendOnce(postRef, data, function(tx) {
          tx.set(postRef, data);
          if (data.anon) tx.set(doc(db, "postAuthors", postRef.id), authorRecord(uid, serverTimestamp()));
        });
      };

      // Same split for replies: anon -> uid-free reply + /postAuthors/{postId}/replies/{replyId}.
      // The feed's counter moves in the same write, so it can't miss or double.
      Backend.addReply = function(postId, uid, authorName, isAnon, body, hue, id) {
        var data = replyPayload(uid, authorName, isAnon, body, hue, serverTimestamp());
        data.counted = true;  // rules: only with its +1 below, and only then can deleting it take one off
        var replyRef = doc(db, "posts", postId, "replies", id || Backend.newId());
        return sendOnce(replyRef, data, function(tx) {
          tx.set(replyRef, data);
          if (data.anon) tx.set(doc(db, "postAuthors", postId, "replies", replyRef.id), authorRecord(uid, serverTimestamp()));
          tx.update(doc(db, "posts", postId), { replyCount: increment(1), lastReply: replyRef.id });
        });
      };

      // Applies her changes to /userPrivate/{uid} (owner-only in rules) and resolves with
      // what it now holds. A transaction, so two phones can't undo each other. The rules
      // cap each list at 2000; the oldest go first.
      Backend.keepPrivate = function(uid, changes) {
        var ref = doc(db, "userPrivate", uid);
        return runTransaction(db, function(tx) {
          return tx.get(ref).then(function(s) {
            var out = Backend.keptApply(s.exists() ? s.data() : null, changes);
            for (var k in out) out[k] = out[k].slice(-2000);
            if (changes.length) tx.set(ref, out);
            return out;
          });
        });
      };
      // Rules answer only the author (or a moderator); anyone else is refused.
      Backend.wroteAnon = function(uid, postId, replyId) {
        return getDoc(replyId ? doc(db, "postAuthors", postId, "replies", replyId) : doc(db, "postAuthors", postId)).then(function(s) {
          return s.exists() && s.data().uid === uid;
        }, function(e) { if (e && e.code === "permission-denied") return false; throw e; });
      };

      Backend.updatePost = function(postId, title, body) {
        return updateDoc(doc(db, "posts", postId), {
          title: str(title, ""),
          body: str(body, ""),
          editedAt: serverTimestamp()
        });
      };

      Backend.updateReply = function(postId, replyId, body) {
        return updateDoc(doc(db, "posts/" + postId + "/replies", replyId), {
          body: str(body, ""),
          editedAt: serverTimestamp()
        });
      };

      Backend.addReport = function(postId, reason, reporterUid, replyId) {
        return addDoc(collection(db, "reports"), Object.assign(replyId ? { replyId: replyId } : {}, {
          postId: str(postId, "unknown"),
          reason: str(reason, "reported"),
          reporterUid: reporterUid,
          createdAt: serverTimestamp()
        }));
      };

      // serverTimestamps: "estimate" gives our own just-written docs a local time
      // instead of null while the write is pending, so ordering/labels stay sane.
      Backend.listenPosts = function(circleId, cb, onError) {
        var q = query(collection(db, "posts"), orderBy("createdAt", "desc"), limit(100));
        return onSnapshot(q, function(snap) {
          var posts = [];
          snap.forEach(function(d) {
            var data = d.data({ serverTimestamps: "estimate" });
            data.id = d.id;
            if (circleId && circleId !== "all" && data.circle !== circleId) return;
            posts.push(data);
          });
          cb(posts);
        }, function(e) {
          console.error("listenPosts failed", e);
          if (onError) onError(e);
        });
      };

      Backend.listenReplies = function(postId, cb, onError) {
        var q = query(collection(db, "posts/" + postId + "/replies"), orderBy("createdAt", "asc"));
        return onSnapshot(q, function(snap) {
          var replies = [];
          snap.forEach(function(d) {
            var data = d.data({ serverTimestamps: "estimate" });
            data.id = d.id;
            replies.push(data);
          });
          cb(replies);
        }, function(e) {
          console.error("listenReplies failed", e);
          if (onError) onError(e);
        });
      };

      // ---- Meetups (2026-12-28, see /meetups and /meetupRsvps in firestore.rules).
      // One RSVP = one doc /meetupRsvps/{meetupId}_{uid}; the count is how many there
      // are, so nobody can forge it. Our own unconfirmed writes are skipped (their
      // server time is still null): a mom only ever sees what the server accepted.
      function listenByCity(name, ck, cb, onError) {
        return onSnapshot(query(collection(db, name), where("cityKey", "==", ck)), function(snap) {
          var items = [];
          snap.forEach(function(d) {
            var data = d.data();
            if (!data.createdAt) return;
            if (data.cancelled && !data.cancelledAt) data.cancelled = false;
            data.id = d.id;
            items.push(data);
          });
          cb(items);
        }, onError);
      }
      Backend.listenMeetups = function(ck, cb, onError) { return listenByCity("meetups", ck, cb, onError); };
      Backend.listenRsvps = function(ck, cb, onError) { return listenByCity("meetupRsvps", ck, cb, onError); };
      Backend.addMeetup = function(uid, m) {
        return addDoc(collection(db, "meetups"), {
          uid: uid, host: m.host, title: m.title, place: m.place, desc: m.desc, city: m.city, cityKey: m.cityKey, tz: m.tz,
          startsAt: modules[2].Timestamp.fromMillis(m.startsAt), cancelled: false, createdAt: serverTimestamp()
        });
      };
      Backend.cancelMeetup = function(id) {
        return updateDoc(doc(db, "meetups", id), { cancelled: true, cancelledAt: serverTimestamp() });
      };
      Backend.setRsvp = function(uid, name, m, on) {
        var ref = doc(db, "meetupRsvps", m.id + "_" + uid);
        return on ? setDoc(ref, { meetup: m.id, uid: uid, name: name, cityKey: m.cityKey, createdAt: serverTimestamp() }) : deleteDoc(ref);
      };
      Backend.getMeetup = function(id) {
        return getDoc(doc(db, "meetups", id)).then(function(snap) { return snap.exists() ? snap.data() : null; });
      };
      // Moderators only: the meetup, its RSVPs and its reports in one batch.
      Backend.removeMeetup = function(id) {
        return Promise.all([
          getDocs(query(collection(db, "meetupRsvps"), where("meetup", "==", id))),
          getDocs(query(collection(db, "reports"), where("postId", "==", "meetup:" + id)))
        ]).then(function(res) {
          var batch = writeBatch(db);
          res.forEach(function(s) { s.forEach(function(d) { batch.delete(d.ref); }); });
          batch.delete(doc(db, "meetups", id));
          return batch.commit();
        });
      };

      // ---- Hellos and private chat (2026-12-28; the paths are explained in
      // firestore.rules). Writes are transactions for the same reason as setNearby: they
      // resolve only once the server has them, and nothing shows as sent before that.
      Backend.chatId = function(a, b) { return a < b ? a + "_" + b : b + "_" + a; };
      function listenList(q, cb, onError) {
        return onSnapshot(q, { includeMetadataChanges: true }, function(snap) {
          if (snap.metadata.fromCache) return;
          var items = [];
          snap.forEach(function(d) { var x = d.data(); x.id = d.id; items.push(x); });
          cb(items);
        }, onError);
      }
      // side: "from" = hellos she sent, "to" = hellos she got.
      Backend.listenHellos = function(uid, side, cb, onError) {
        return listenList(query(collection(db, "hellos"), where(side, "==", uid)), cb, onError);
      };
      Backend.listenChats = function(uid, cb, onError) {
        return listenList(query(collection(db, "chats"), where("moms", "array-contains", uid)), cb, onError);
      };
      Backend.listenChatPrivate = function(uid, cb, onError) {
        return listenList(collection(db, "chatPrivate", uid, "moms"), cb, onError);
      };
      // The newest 200, oldest first.
      Backend.listenMessages = function(chatId, cb, onError) {
        var q = query(collection(db, "chats", chatId, "messages"), orderBy("createdAt", "desc"), limit(200));
        return listenList(q, function(items) { cb(items.reverse()); }, onError);
      };
      Backend.sayHi = function(uid, to, name) {
        return runTransaction(db, function(tx) {
          tx.set(doc(db, "hellos", uid + "_" + to), { from: uid, to: to, name: name, createdAt: serverTimestamp() });
          return Promise.resolve();
        });
      };
      // The message and the inbox line, together or not at all.
      Backend.sendMessage = function(uid, other, text) {
        var chat = doc(db, "chats", Backend.chatId(uid, other)), msg = doc(collection(chat, "messages"));
        return runTransaction(db, function(tx) {
          tx.set(msg, { from: uid, text: text, createdAt: serverTimestamp() });
          tx.set(chat, { moms: [uid, other].sort(), lastId: msg.id, lastFrom: uid, lastText: text, lastAt: serverTimestamp() });
          return Promise.resolve();
        });
      };
      // Her own notes about one mom: {name, blocked, ignored}; read: true stamps readAt.
      Backend.setChatPrivate = function(uid, other, data) {
        var d = plain(data);
        if (d.read) { delete d.read; d.readAt = serverTimestamp(); }
        return runTransaction(db, function(tx) {
          tx.set(doc(db, "chatPrivate", uid, "moms", other), d, { merge: true });
          return Promise.resolve();
        });
      };
      Backend.reportChat = function(uid, other, otherName, reason, messageIds) {
        var id = Backend.chatId(uid, other);
        return runTransaction(db, function(tx) {
          tx.set(doc(db, "reports", "chat_" + id + "_" + uid), { postId: "chat:" + id, reason: str(reason, "Reported").slice(0, 60),
            reporterUid: uid, about: other, aboutName: otherName, messages: messageIds, createdAt: serverTimestamp() });
          return Promise.resolve();
        });
      };
      // Moderators: the reported messages, by id (rules refuse any other message).
      Backend.getMessages = function(chatId, ids) {
        return Promise.all(ids.map(function(id) { return getDoc(doc(db, "chats", chatId, "messages", id)); })).then(function(snaps) {
          return snaps.filter(function(s) { return s.exists(); }).map(function(s) { return s.data(); });
        });
      };

      // ---- Moderation (rules are the real gate; see firestore.rules isModerator()).
      // Resolves true only if /moderators/{uid} exists. Rules let a mom read only her
      // own moderators doc, so this never leaks who the moderators are.
      Backend.checkModerator = function(uid) {
        return getDoc(doc(db, "moderators", uid)).then(function(snap) { return snap.exists(); });
      };

      Backend.listenReports = function(cb, onError) {
        var q = query(collection(db, "reports"), orderBy("createdAt", "desc"));
        return onSnapshot(q, function(snap) {
          var reports = [];
          snap.forEach(function(d) {
            var data = d.data({ serverTimestamps: "estimate" });
            data.id = d.id;
            reports.push(data);
          });
          cb(reports);
        }, function(e) {
          console.error("listenReports failed", e);
          if (onError) onError(e);
        });
      };

      Backend.deleteReport = function(reportId) {
        return deleteDoc(doc(db, "reports", reportId));
      };

      // Null when the post no longer exists (already removed by its author/a moderator).
      Backend.getPost = function(postId) {
        return getDoc(doc(db, "posts", postId)).then(function(snap) {
          if (!snap.exists()) return null;
          var data = snap.data({ serverTimestamps: "estimate" });
          data.id = snap.id;
          return data;
        });
      };

      // Moderator "Remove post". Firestore does not cascade deletes, so the replies,
      // the post itself and every report about it go in ONE batch: all-or-nothing, and
      // rules check each write (a non-moderator gets permission-denied for the lot).
      // A post that is already gone just has its reports cleared. Batches cap at 500
      // writes, far beyond a single post's replies at this community's size.
      // One post, fast: a plain request with her sign-in token. The live channel can take
      // seconds to come back after the app was in the background; this never waits for it.
      function plainValue(v) {
        if ("nullValue" in v) return null;
        if ("integerValue" in v || "doubleValue" in v) return Number("integerValue" in v ? v.integerValue : v.doubleValue);
        if ("timestampValue" in v) return Date.parse(v.timestampValue);
        if ("arrayValue" in v) return (v.arrayValue.values || []).map(plainValue);
        if ("mapValue" in v) return plainFields(v.mapValue.fields);
        return "stringValue" in v ? v.stringValue : v.booleanValue;
      }
      function plainFields(f) { var o = {}; for (var k in f || {}) o[k] = plainValue(f[k]); return o; }
      Backend.getPostNow = function(postId) {
        var u = auth.currentUser;
        if (Backend.usingEmulators || !u || !u.getIdToken) return Backend.getPost(postId);
        return u.getIdToken().then(function(t) {
          return fetch("https://firestore.googleapis.com/v1/projects/" + window.FIREBASE_CONFIG.projectId +
            "/databases/(default)/documents/posts/" + encodeURIComponent(postId), { headers: { Authorization: "Bearer " + t } });
        }).then(function(r) {
          if (r.status === 404) return null;
          if (!r.ok) throw new Error("post " + r.status);
          return r.json().then(function(d) { var p = plainFields(d.fields); p.id = postId; return p; });
        }).catch(function() { return Backend.getPost(postId); });
      };

      Backend.removePost = function(postId) {
        var postRef = doc(db, "posts", postId);
        return Promise.all([
          getDoc(postRef),
          getDocs(collection(db, "posts/" + postId + "/replies")),
          getDocs(query(collection(db, "reports"), where("postId", "==", postId)))
        ]).then(function(res) {
          var batch = writeBatch(db);
          res[1].forEach(function(d) { batch.delete(d.ref); });
          res[2].forEach(function(d) { batch.delete(d.ref); });
          if (res[0].exists()) batch.delete(postRef);
          return batch.commit();
        });
      };

      // Author "Delete post": her own post (and, if anonymous, her private author
      // record) in one batch. Other moms' replies stay orphaned: rules only let a
      // moderator delete those, and the feed reads posts so they are never shown.
      // anon comes from the post doc itself (the feed cache can miss a post opened by
      // link). A transaction: it asks the server, and offline it fails instead of waiting.
      Backend.deletePost = function(postId, anon) {
        var ref = doc(db, "posts", postId);
        return runTransaction(db, function(tx) {
          return tx.get(ref).then(function(snap) {
            if (!snap.exists()) return;
            tx.delete(ref);
            if (anon || (snap.data() || {}).anon === true) tx.delete(doc(db, "postAuthors", postId));
          });
        });
      };
      // Author (or moderator) "Delete reply": the reply and, if anonymous, its
      // private author record. The feed's count goes down in the same write; lastGone
      // names the deleted reply, which is how the rules know the -1 is real. A reply that
      // was never counted for sure (an old app's) is refused the -1: then just delete it.
      Backend.deleteReply = function(postId, replyId, anon) {
        var ref = doc(db, "posts", postId, "replies", replyId), post = doc(db, "posts", postId);
        function run(minus) { return runTransaction(db, function(tx) {
          return Promise.all([tx.get(ref), tx.get(post)]).then(function(s) {
            if (!s[0].exists()) return;
            tx.delete(ref);
            if (anon || s[0].data().anon === true) tx.delete(doc(db, "postAuthors", postId, "replies", replyId));
            if (minus && s[1].exists() && s[1].data().replyCount > 0) tx.update(post, { replyCount: increment(-1), lastGone: replyId });
          });
        }); }
        return run(true).catch(function(e) { if (e && e.code === "permission-denied") return run(false); throw e; });
      };

      // ---- Reactions (see the long comment in firestore.rules). One batch writes
      // BOTH her marker /userReactions/{uid}/marks/{markId} and the +-1 on the
      // post's (or reply's) reactions.{r} counter; rules accept each half only
      // alongside the other, so the count can't drift or be stuffed. Firestore's
      // latency compensation fires every listener at once with the pending write
      // (instant feedback) and rolls it back automatically if the commit is denied.
      // markId: "<postId>_<r>" or "<postId>_<replyId>_<r>" (auto ids have no "_").
      Backend.markId = function(postId, replyId, r) {
        return replyId ? postId + "_" + replyId + "_" + r : postId + "_" + r;
      };
      Backend.setReaction = function(uid, postId, replyId, r, on) {
        var markRef = doc(db, "userReactions", uid, "marks", Backend.markId(postId, replyId, r));
        var target = replyId ? doc(db, "posts", postId, "replies", replyId) : doc(db, "posts", postId);
        var batch = writeBatch(db);
        if (on) batch.set(markRef, { post: postId, reply: replyId || null, r: r, at: serverTimestamp() });
        else batch.delete(markRef);
        var bump = {};
        bump["reactions." + r] = increment(on ? 1 : -1);
        batch.update(target, bump);
        return batch.commit();
      };
      // Her own markers -> cb({ "<postId>:<r>" | "<postId>/<replyId>:<r>": true }),
      // the same key shape app.js uses for reaction buttons (data-key + ":" + r).
      Backend.listenMyReactions = function(uid, cb, onError) {
        return onSnapshot(collection(db, "userReactions", uid, "marks"), function(snap) {
          var mine = {};
          snap.forEach(function(d) {
            var m = d.data();
            if (!m || typeof m.post !== "string" || typeof m.r !== "string") return;
            mine[(m.reply ? m.post + "/" + m.reply : m.post) + ":" + m.r] = true;
          });
          cb(mine);
        }, function(e) {
          console.error("listenMyReactions failed", e);
          if (onError) onError(e);
        });
      };
      // ---- Feedback ("💬 Send feedback"). Write-only for moms: rules allow create
      // with exactly these keys and let ONLY moderators read (Firebase console or
      // Me -> Moderation). kind is null when she didn't pick one.
      Backend.addFeedback = function(uid, text, kind, contactOk, page, ua) {
        return addDoc(collection(db, "feedback"), {
          uid: uid,
          text: str(text, ""),
          kind: kind || null,
          contactOk: !!contactOk,
          page: str(page, "").slice(0, 200),
          ua: str(ua, "").slice(0, 300),
          createdAt: serverTimestamp()
        });
      };
      Backend.listenFeedback = function(cb, onError) {
        var q = query(collection(db, "feedback"), orderBy("createdAt", "desc"), limit(100));
        return onSnapshot(q, function(snap) {
          var items = [];
          snap.forEach(function(d) {
            var data = d.data({ serverTimestamps: "estimate" });
            data.id = d.id;
            items.push(data);
          });
          cb(items);
        }, function(e) {
          console.error("listenFeedback failed", e);
          if (onError) onError(e);
        });
      };
      // Test hook (emulator rules checks in the two-user harness); grants nothing
      // beyond what the page could already do -- firestore.rules is the gate.
      Backend._fs = modules[2];

      // ---- Closed beta: invite codes (2026-10-12). firestore.rules is the real
      // gate (isMember()); these are thin calls. Timestamps come back as millis
      // (expiresAtMs / createdAtMs) so app.js never touches Firestore types.
      function inviteData(snap) {
        var d = snap.data({ serverTimestamps: "estimate" }) || {};
        var out = { code: snap.id, maxUses: d.maxUses, uses: d.uses, note: d.note || null, createdBy: d.createdBy };
        out.expiresAtMs = d.expiresAt && d.expiresAt.toMillis ? d.expiresAt.toMillis() : null;
        out.createdAtMs = d.createdAt && d.createdAt.toMillis ? d.createdAt.toMillis() : null;
        return out;
      }
      // True when /members/{uid} exists (rules: she may read only her own).
      Backend.checkMember = function(uid) {
        return getDoc(doc(db, "members", uid)).then(function(snap) { return snap.exists(); });
      };
      // One invite by exact code (rules allow `get`, never `list`, for non-moderators).
      // Null when there is no such code.
      Backend.getInvite = function(code) {
        return getDoc(doc(db, "invites", code)).then(function(snap) { return snap.exists() ? inviteData(snap) : null; });
      };
      // Redemption is ONE batch: her member doc + exactly +1 on the code's uses.
      // Rules accept each half only alongside the other (redeemedWith / redeemBump),
      // and increment(1) is applied server-side, so two moms racing for the last
      // seat can't both get in (the second sees uses == maxUses and is denied).
      Backend.redeemInvite = function(uid, code) {
        var batch = writeBatch(db);
        batch.set(doc(db, "members", uid), { code: code, joinedAt: serverTimestamp() });
        batch.update(doc(db, "invites", code), { uses: increment(1) });
        return batch.commit();
      };
      // Moderators only. setDoc on an existing code would be an update, which rules
      // reject (uses/createdBy may not change), so a collision fails instead of
      // overwriting a live code.
      Backend.createInvite = function(uid, code, maxUses, note, expiresAtMs) {
        var data = { maxUses: maxUses, uses: 0, createdBy: uid, createdAt: serverTimestamp() };
        if (note) data.note = str(note, "").slice(0, 80);
        if (expiresAtMs) data.expiresAt = modules[2].Timestamp.fromMillis(expiresAtMs);
        return setDoc(doc(db, "invites", code), data);
      };
      Backend.listenInvites = function(cb, onError) {
        var q = query(collection(db, "invites"), orderBy("createdAt", "desc"), limit(200));
        return onSnapshot(q, function(snap) {
          var items = [];
          snap.forEach(function(d) { items.push(inviteData(d)); });
          cb(items);
        }, function(e) {
          console.error("listenInvites failed", e);
          if (onError) onError(e);
        });
      };
      // "Disable" = no seats left (maxUses := uses); the code stays listed for the record.
      Backend.disableInvite = function(code, uses) {
        return updateDoc(doc(db, "invites", code), { maxUses: uses });
      };
      Backend.deleteInvite = function(code) {
        return deleteDoc(doc(db, "invites", code));
      };
      Backend.updateInviteSeats = function(code, newMaxUses) {
        return updateDoc(doc(db, "invites", code), { maxUses: newMaxUses });
      };
      Backend.requestInvite = function(name, city, note) {
        if (!Backend.user) return Promise.reject(new Error("No user"));
        return setDoc(doc(db, "waitlist", Backend.user.uid), {
          name: String(name || "").slice(0, 50),
          city: String(city || "").slice(0, 50),
          note: String(note || "").slice(0, 100),
          createdAt: serverTimestamp()
        });
      };
      Backend.listenWaitlist = function(cb, onError) {
        var q = query(collection(db, "waitlist"), orderBy("createdAt", "asc"), limit(200));
        return onSnapshot(q, function(snap) {
          var items = [];
          snap.forEach(function(d) {
            var data = d.data({ serverTimestamps: "estimate" });
            data.uid = d.id;
            items.push(data);
          });
          cb(items);
        }, function(e) {
          if (onError) onError(e);
        });
      };
      Backend.deleteWaitlist = function(uid) {
        return deleteDoc(doc(db, "waitlist", uid));
      };
      Backend.listenMembers = function(cb, onError) {
        return onSnapshot(collection(db, "members"), function(snap) {
          var items = {};
          snap.forEach(function(d) { items[d.id] = d.data({ serverTimestamps: "estimate" }); });
          cb(items);
        }, function(e) { if (onError) onError(e); });
      };
      Backend.listenProfiles = function(cb, onError) {
        return onSnapshot(collection(db, "profiles"), function(snap) {
          var items = {};
          snap.forEach(function(d) { items[d.id] = d.data(); });
          cb(items);
        }, function(e) { if (onError) onError(e); });
      };

      // ---- New-post push notifications. Lazy-loads firebase-messaging only when a
      // mom taps the toggle (never on page load). The worker is registered with a
      // RELATIVE url + scope so it works under /momsakhi-signin-test/ as well as /.
      var pushToken = null;
      // Resolves with reg once its worker is activated (the FCM-scope equivalent of
      // navigator.serviceWorker.ready, which only tracks the page's own sw.js).
      function swActive(reg) {
        if (reg.active) return Promise.resolve(reg);
        var w = reg.installing || reg.waiting;
        if (!w) return navigator.serviceWorker.ready.then(function() { return reg; });
        return new Promise(function(res, rej) {
          var t = setTimeout(function() { rej(new Error("Notification service didn't start")); }, 15000);
          w.addEventListener("statechange", function() {
            if (w.state === "activated") { clearTimeout(t); res(reg); }
            else if (w.state === "redundant") { clearTimeout(t); rej(new Error("Notification service failed to start")); }
          });
        });
      }
      function messagingToken() {
        if (Backend.inApp) return nativeCall("push").then(function(r) { return r.token; });
        if (!("Notification" in window) || !("serviceWorker" in navigator)) {
          return Promise.reject(new Error("This browser can't show notifications"));
        }
        return Notification.requestPermission().then(function(perm) {
          if (perm !== "granted") throw new Error("Notifications are blocked for this site");
          return Promise.all([
            import("https://www.gstatic.com/firebasejs/10.4.0/firebase-messaging.js"),
            navigator.serviceWorker.register("firebase-messaging-sw.js", { scope: "./firebase-cloud-messaging-push-scope" })
          ]);
        }).then(function(r) {
          // getToken needs an ACTIVE worker on this registration; a fresh install is
          // still "installing" and FCM fails with "no active Service Worker".
          return swActive(r[1]).then(function(reg) { return [r[0], reg]; });
        }).then(function(r) {
          var m = r[0];
          var opts = { serviceWorkerRegistration: r[1] };
          if (window.FIREBASE_VAPID_KEY) opts.vapidKey = window.FIREBASE_VAPID_KEY;
          Backend._messaging = Backend._messaging || m.getMessaging(app);
          Backend._fcm = m;
          return m.getToken(Backend._messaging, opts);
        });
      }
      // field is "notifyNewPosts" or "notifyReplies". Turning one on saves the token;
      // turning one off keeps the token only while the OTHER is still on.
      Backend.enablePush = function(uid, field) {
        return messagingToken().then(function(token) {
          if (!token) throw new Error("No push token");
          pushToken = token;
          var data = { fcmTokens: modules[2].arrayUnion(token) };
          data[field || "notifyNewPosts"] = true;
          // Replies default ON the first time push is enabled (the sender
          // also treats a missing flag as on); an explicit off is never overwritten.
          return getDoc(doc(db, "users", uid)).catch(function() { return null; }).then(function(s) {
            var prev = s && s.exists() ? s.data() : {};
            if (prev.notifyReplies === undefined) data.notifyReplies = true;
            return setDoc(doc(db, "users", uid), data, { merge: true });
          });
        });
      };
      Backend.disablePush = function(uid, field, keepToken) {
        var data = {};
        data[field || "notifyNewPosts"] = false;
        if (keepToken) return setDoc(doc(db, "users", uid), data, { merge: true });
        var tok = pushToken;
        var drop = (!Backend.inApp && Backend._fcm && Backend._messaging) ? Backend._fcm.deleteToken(Backend._messaging).catch(function() {}) : Promise.resolve();
        data.fcmTokens = tok ? modules[2].arrayRemove(tok) : [];
        return drop.then(function() { pushToken = null; return setDoc(doc(db, "users", uid), data, { merge: true }); });
      };
      Backend.getPushPref = function(uid) {
        return getDoc(doc(db, "users", uid)).then(function(s) {
          var d = s.exists() ? s.data() : {};
          return { notifyNewPosts: !!d.notifyNewPosts, notifyReplies: d.notifyReplies !== false && !!(d.fcmTokens && d.fcmTokens.length) };
        });
      };

    }).catch(function(e) {
      console.error("Firebase load failed, demo mode fallback", e);
      Backend.isReal = false;
    });
  } else {
    Backend.ready = Promise.resolve();
  }
})();
