/* MomSakhi prototype — single-file SPA, zero backend.
 *
 * Why this shape: the prototype must open from `python3 -m http.server` (or even
 * file://) with no build step, so it is plain ES2017 in one IIFE. Views are pure
 * functions of (route, store) that return HTML strings; a single delegated click
 * handler on #app dispatches `data-act` attributes. Hash routes (#home, #q/p1,
 * #chat/m1 ...) make every screen deep-linkable, which is also what the
 * screenshot script relies on.
 *
 * State: immutable mock content lives in data.js (window.AANGAN_DATA). Anything
 * the visitor does (posts, reactions, RSVPs, hi-requests, chats, privacy
 * settings) is kept in `store` and persisted to localStorage so a demo survives
 * a refresh. "Reset demo" on the Me tab clears it.
 *
 * Real mode (Firebase, see backend.js): posts, replies and reactions live in
 * Firestore and every signed-in mom sees them live. Reaction counts are shared
 * counters on each post/reply; her own pressed state is her Firestore markers.
 */
(function () {
  "use strict";

  var D = window.AANGAN_DATA;
  var BRAND = D.brand; // single rename point: change brand.name in data.js
  var STORE_KEY = "aangan.demo.v1";

  // ---------------------------------------------------------------- store
  function freshStore() {
    return {
      onboarded: false,
      // Free-text city, optional ("" = not set). Only the meetup features (Meetups
      // tab + Nearby moms) need it; everything else works without. See cityGate().
      city: "",
      profile: { nickname: D.me.nickname, fullName: "", email: "", anonByDefault: true, stages: [], langs: [] },
      verify: { phone: false, google: false },
      authMethod: null,
      nearbyOn: false,
      msgPolicy: "mutual",
      posts: [],          // posts created in this demo session
      answers: {},        // postId -> [answers created in this demo]
      myAnon: {},         // postId -> true (for anonymous posts authored by this device)
      reacted: {},        // DEMO mode: "p1:hug" | "p1/a2:helpful" -> true
      // REAL mode: optimistic cache of HER Firestore markers (same key shape), so
      // pressed state paints before listenMyReactions answers. Firestore wins.
      reactedLive: {},
      reactedLiveUid: null,
      rsvp: {},           // eventId -> true
      req: {},            // momId -> "pending" | "accepted"
      chats: {},          // momId -> [messages]
      hidden: [],         // post ids hidden by this user
      reports: [],        // demo-mode reports (real mode reads Firestore /reports)
      blocked: [],        // author nicknames / mom ids blocked
      joined: {},         // circleId -> true
      saved: {},          // postId -> true (bookmarked posts)
      keptBase: null,     // blocked, hidden and saved as her account last had them (syncKept)
      drafts: {},         // unsent words: {ask, replies: {postId: ...}} (keepDrafts)
      customEvents: []    // user-created meetups
    };
  }
  // City is whatever the mom types (any city, town or area worldwide -- India or
  // abroad, ideally "City, Country"), so it is only
  // normalised, never matched against a list: control chars dropped, whitespace
  // collapsed, trimmed, capped at CITY_MAX. It is ALWAYS esc()'d when rendered.
  var CITY_MAX = 40;
  function cleanCity(v) {
    return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, CITY_MAX).trim();
  }
  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var s = Object.assign(freshStore(), JSON.parse(raw));
        // Before 2026-10-09 city was a picker id ("mv-sv"); an id is not a city
        // name, so old stores start with no city rather than a fake one.
        s.city = (typeof s.city === "string" && s.city !== "mv-sv") ? cleanCity(s.city) : "";
        delete s.waitlist;
        s.saved = (s.saved && typeof s.saved === "object") ? s.saved : {};
        s.customEvents = Array.isArray(s.customEvents) ? s.customEvents : [];
        // Live site: demo-session leftovers (made-up posts, replies, reports, chats,
        // "verified by phone") must never show; real data comes from Firestore.
        var fc = window.FIREBASE_CONFIG;
        if (fc && fc.apiKey) {
          var f = freshStore();
          ["posts", "answers", "reacted", "reports", "chats", "req", "rsvp", "customEvents", "verify", "authMethod"].forEach(function (k) { s[k] = f[k]; });
          try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* private mode */ }
        }
        return s;
      }
    } catch (e) { /* private mode or bad JSON: start fresh */ }
    return freshStore();
  }
  var store = load();
  // Moderator state is deliberately NOT in `store`: it must never be persisted to
  // localStorage (a stale/forged flag would only hide buttons anyway -- Firestore
  // rules are the real gate). Reset on every auth change by syncModerator().
  var modState = { isMod: false, reports: [], unsub: null, postCache: {}, fetching: {}, feedback: [], unsubFb: null, invites: [], unsubInv: null };
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); return true; } catch (e) {
      // Phone full: a draft's photo must not cost her the words, blocks and settings.
      var ask = store.drafts && store.drafts.ask;
      if (!ask || !ask.photo) return false;
      ask.photo = null;
      return save();
    }
  }

  // ---- Who she blocked, what she hid and saved: in her own /userPrivate/{uid} doc,
  // which only her account can open, so they survive signing out and a new phone. The
  // phone's copy is what the app reads; what changed since keptBase is sent up, so a
  // phone that has never synced carries over all it has.
  var KEPT = ["blocked", "hidden", "saved"];
  function freshKept(uid) { return { uid: uid, busy: null, timer: null, wait: false }; }
  var kept = freshKept(null);
  function keptNow() { return { blocked: store.blocked.slice(), hidden: store.hidden.slice(), saved: Object.keys(store.saved).filter(isSaved) }; }
  function keptChanges(from, to) {
    var ops = [];
    KEPT.forEach(function (k) {
      var a = (from && from[k]) || [], b = to[k];
      a.forEach(function (x) { if (b.indexOf(x) < 0) ops.push([k, x, false]); });
      b.forEach(function (x) { if (a.indexOf(x) < 0) ops.push([k, x, true]); });
    });
    return ops;
  }
  // Resolves true once her account has everything this phone has.
  function syncKept() {
    var B = window.Backend, u = B && B.user;
    if (!isRealMode() || !u || !B.keepPrivate) return Promise.resolve(true);
    if (kept.uid !== u.uid) { clearTimeout(kept.timer); kept = freshKept(u.uid); }
    if (kept.busy) return kept.busy;
    var mine = kept, sent = keptNow(), end = function () {
      mine.busy = null;
      var held = mine.wait; mine.wait = false;
      return held;
    };
    clearTimeout(mine.timer);
    // Signing in on a phone that has nothing of hers: hold the feed (4 s at most) rather
    // than show a mom she blocked.
    if (!store.keptBase && !keptChanges(null, sent).length) { mine.wait = true; setTimeout(function () { if (mine.wait) { mine.wait = false; rerenderIdle(); } }, 4000); }
    mine.busy = B.keepPrivate(u.uid, keptChanges(store.keptBase, sent)).then(function (got) {
      var held = end();
      if (kept !== mine || !B.user || B.user.uid !== mine.uid) return false;
      store.keptBase = got;
      var now = keptNow(), since = keptChanges(sent, now), next = B.keptApply(got, since);
      store.blocked = next.blocked; store.hidden = next.hidden; store.saved = {};
      next.saved.forEach(function (id) { store.saved[id] = true; });
      save();
      if (held || keptChanges(now, next).length) rerenderIdle();
      return since.length ? syncKept() : true;
    }, function (e) {
      console.warn("MomSakhi: blocked, hidden and saved not synced yet", e);
      if (end()) rerenderIdle();
      if (kept === mine) mine.timer = setTimeout(syncKept, 30000);
      return false;
    });
    return mine.busy;
  }
  // Never redraw under her fingers.
  function rerenderIdle() { var a = document.activeElement; if (!a || !/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) rerender(); }
  // Another mom's phone copy must not reach this one, on screen or in her account.
  function claimStore(u) {
    if (store.memberUid && store.memberUid !== u.uid) { store = freshStore(); dropDrafts(); }
    keepTries(tries().filter(function (t) { return !t.anon || t.who === hash(u.uid); }));
  }

  // An anonymous post carries no uid, so ask the private author record (readable only by
  // its author and moderators) whether it is hers, then open the menu. True = wait.
  var notMine = {};
  function checkingAnon(key, el) {
    var B = window.Backend, u = B.user, k = u && u.uid + key, at = location.hash;
    if (!isRealMode() || !u || !B.wroteAnon || (store.myAnon && store.myAnon[key]) || notMine[k]) return false;
    var id = key.split("_");
    el.disabled = true;
    Promise.race([B.wroteAnon(u.uid, id[0], id[1]), new Promise(function (r, no) { setTimeout(no, 3000); })]).then(function (hers) {
      if (B.user !== u) return;
      if (hers) { store.myAnon[key] = true; save(); } else notMine[k] = true;
      return true;
    }, function () { notMine[k] = true; return false; }).then(function (sure) {
      el.disabled = false;
      if (B.user === u && location.hash === at) onClick({ target: el });
      if (!sure) delete notMine[k];  // no answer: ask again next time
    });
    return true;
  }

  // ------------------------------------------------- closed beta: invite codes
  // 2026-10-14 OPEN BETA: the gate below is switched off (gateOn() is always
  // false, accessFor() always grants). Kept as legacy so old links/codes and the
  // Moderation > Invite codes list keep working. Original 2026-10-12 notes:
  // 2026-10-12. Real mode only (demo mode never gates). A signed-in mom needs a
  // /members/{uid} doc (or to be a moderator) before she can read or write
  // anything; firestore.rules isMember() is the REAL gate, this is just the UI.
  //  - Codes: SAKHI- + 6 chars from an alphabet without 0/O/1/I (32 symbols, so
  //    byte % 32 is unbiased). 6 rather than 4 chars: a non-member may `get` any
  //    code by exact id, and 32^6 (~1e9) makes guessing a live code hopeless where
  //    32^4 (~1e6) would not be.
  //  - ?invite=CODE (or #route?invite=CODE) is captured at load into localStorage
  //    (INVITE_KEY) and stripped from the URL, so it survives the Google
  //    signInWithRedirect round trip; after sign-in it is prefilled and
  //    auto-submitted once.
  //  - access.status: "checking" | "member" | "none" | "error". store.memberUid
  //    caches "this uid was a member" so a returning member never sees a gate
  //    flash while the check runs (the rules still decide every read).
  var INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  var INVITE_LEN = 6;
  var INVITE_RE = /^SAKHI-[A-HJ-NP-Z2-9]{6}$/;
  var INVITE_KEY = "momsakhi.invite";
  var INVITE_LINK = "https://momsakhi.com/?invite=";
  var INVITE_MAX_SEATS = 50;
  var INVITE_NOTE_MAX = 80;
  var INVITE_ERR = {
    format: "That doesn\u2019t look like an invite code. Codes look like SAKHI-7F3KQ9.",
    missing: "We couldn\u2019t find that code. Check it for typos, or ask the mom who invited you for a fresh link.",
    used: "This code has already been used up. Ask the mom who invited you for a new one.",
    expired: "This code has expired. Ask the mom who invited you for a new one."
  };
  function newInviteCode() {
    var bytes = new Uint8Array(INVITE_LEN), c = window.crypto, out = "";
    if (c && c.getRandomValues) c.getRandomValues(bytes);
    else for (var i = 0; i < INVITE_LEN; i++) bytes[i] = Math.floor(Math.random() * 256);
    for (var j = 0; j < INVITE_LEN; j++) out += INVITE_ALPHABET.charAt(bytes[j] % 32);
    return "SAKHI-" + out;
  }
  // Forgiving input: case, spaces, dashes and a missing "SAKHI" prefix are fine.
  // Returns the canonical code, or "" if it can't be one.
  function normalizeInviteCode(v) {
    var s = String(v == null ? "" : v).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (s.indexOf("SAKHI") === 0) s = s.slice(5);
    var code = "SAKHI-" + s;
    return INVITE_RE.test(code) ? code : "";
  }
  function inviteLink(code) { return INVITE_LINK + encodeURIComponent(code); }
  // Pure: pull invite=... out of a query string ("a=1&invite=X") -> {value, rest}.
  function stripParam(q, name) {
    var found = null;
    var kept = String(q || "").split("&").filter(function (kv) {
      if (!kv) return false;
      var i = kv.indexOf("="), k = i < 0 ? kv : kv.slice(0, i);
      if (k !== name) return true;
      if (found === null) { try { found = decodeURIComponent((i < 0 ? "" : kv.slice(i + 1)).replace(/\+/g, " ")); } catch (e) { found = ""; } }
      return false;
    });
    return { value: found, rest: kept.join("&") };
  }
  // Pure: invite from location.search or from a "#route?invite=X" hash. Returns
  // the raw value (null if none), its canonical code ("" if malformed) and the
  // search/hash with invite removed (other params such as ?emu=1 are kept).
  function extractInvite(search, hash) {
    var s = stripParam(String(search || "").replace(/^\?/, ""), "invite");
    var h = String(hash || ""), qi = h.indexOf("?"), hv = null, hh = h;
    if (qi >= 0) { var t = stripParam(h.slice(qi + 1), "invite"); hv = t.value; hh = h.slice(0, qi) + (t.rest ? "?" + t.rest : ""); }
    var raw = s.value !== null ? s.value : hv;
    return { raw: raw, code: raw === null ? "" : normalizeInviteCode(raw), search: s.rest ? "?" + s.rest : "", hash: hh === "#" ? "" : hh };
  }
  // "ok" | "missing" | "used" (no seats left, incl. disabled) | "expired".
  function inviteStatus(inv, nowMs) {
    if (!inv) return "missing";
    if (inv.expiresAtMs && nowMs >= inv.expiresAtMs) return "expired";
    if (!(inv.uses < inv.maxUses)) return "used";
    return "ok";
  }
  function pendingInvite() { try { return localStorage.getItem(INVITE_KEY) || ""; } catch (e) { return ""; } }
  // src "link" = captured from an invite link (survives the sign-in redirect, so the
  // gate can say "Filled in from your invite link"); "typed" = she entered it.
  function setPendingInvite(v, src) {
    try { if (v) { localStorage.setItem(INVITE_KEY, String(v).slice(0, 40)); localStorage.setItem(INVITE_KEY + ".src", src || "typed"); } } catch (e) { /* ignore */ }
  }
  function clearPendingInvite() { try { localStorage.removeItem(INVITE_KEY); localStorage.removeItem(INVITE_KEY + ".src"); } catch (e) { /* ignore */ } }
  function inviteFromLink() { try { return localStorage.getItem(INVITE_KEY + ".src") === "link"; } catch (e) { return false; } }
  (function captureInvite() {
    try {
      var loc = window.location;
      var x = extractInvite(loc.search, loc.hash);
      if (x.raw === null) return;
      setPendingInvite(x.code || String(x.raw).trim().toUpperCase(), "link");
      if (window.history && window.history.replaceState) window.history.replaceState(null, "", (loc.pathname || "") + x.search + x.hash);
    } catch (e) { /* never block the app over a link */ }
  })();
  function freshAccess() { return { uid: null, status: "none", promise: null, error: "", code: "", busy: false, autoTried: false }; }
  var access = freshAccess();
  // Should this signed-in mom see the invite screen instead of the app?
  function gateOn() {
    return false; // 2026-10-14 open beta: invite gate removed.
  }
  function hasAccess() { return !isRealMode() || !!(window.Backend && window.Backend.user && !gateOn()); }

  // -------------------------------------------------------------- helpers
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function $(sel, root) { return (root || document).querySelector(sel); }
  function initials(name) {
    var parts = String(name).replace(/([a-z])([A-Z])/g, "$1 $2").split(/[\s._-]+/).filter(Boolean);
    return ((parts[0] || "?")[0] + ((parts[1] || "")[0] || "")).toUpperCase();
  }
  function byId(list, id) { for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i]; return null; }
  function circle(id) { return byId(D.circles, id); }
  function mom(id) { return byId(D.moms, id); }
  function hood(id) { return byId(D.neighbourhoods, id); }

  // ---------------------------------------------------------------- city
  // One city input used by onboarding, the meetups gate and the Me sheet. The
  // <datalist> only SUGGESTS common cities worldwide -- Indian metros plus
  // diaspora hubs written "City, Country" (data.js citySuggestions); any text is
  // accepted. Our moms are Indian moms anywhere in the world, and city names
  // repeat across countries (Hyderabad, Birmingham), so every city input carries
  // CITY_HINT nudging "City, Country" -- meetups match on this exact string.
  // Only one city input is on screen at a time, so the datalist id never collides.
  var CITY_HINT = "Outside India? Add the country too, e.g. “Birmingham, UK”, so you find the right meetups.";
  function hasCity() { return !!store.city; }
  function cityField(id, label, hint) {
    return '<div class="field city-field"><label for="' + id + '">' + label + "</label>" +
      '<input class="input" id="' + id + '" list="city-suggestions" maxlength="' + CITY_MAX + '" value="' + esc(store.city) + '" placeholder="e.g. Pune, San Jose, London" autocomplete="address-level2" enterkeyhint="done" data-city-input="1">' +
      '<datalist id="city-suggestions">' + (D.citySuggestions || []).map(function (c) { return '<option value="' + esc(c) + '">'; }).join("") + "</datalist>" +
      '<p class="hint">' + (hint ? hint + " " : "") + CITY_HINT + "</p></div>";
  }
  // Firestore keeps city on the mom's /profiles/{uid} doc (rules already let the
  // owner write her own doc). Locally it lives in store.city, NOT store.profile,
  // so these two map between the shapes in one place.
  function applyProfile(p) {
    if (!p) return;
    if (typeof p.city === "string") store.city = cleanCity(p.city);
    var rest = Object.assign({}, p); delete rest.city;
    store.profile = Object.assign(store.profile || {}, rest);
  }
  // "Post anonymously" starts ON (anonByDefault born true), matching the
  // anonymity the MomSakhi promotions promise; a mom can switch it off per post or
  // in Settings. Replies always start named, with a per-reply switch to go anonymous.
  function profileDoc() { return Object.assign({}, store.profile, { city: store.city }); }
  // Saves locally always. In real mode it also writes Firestore, but only once
  // she has finished onboarding: a city-only profile doc written mid-onboarding
  // would make getProfile() treat her as onboarded on the next load. Her Nearby
  // entry, if any, moves (or goes) in the same write. Resolves false, with the old
  // city back, if the write failed.
  function saveCity(value, btn) {
    var prev = store.city;
    store.city = cleanCity(value); save();
    var B = window.Backend;
    if (isRealMode() && B.user && store.onboarded) {
      busy(btn);
      return B.saveProfile(B.user.uid, { city: store.city }, nearbyEntry()).then(function () {
        if (btn) btn.disabled = false;
        return true;
      }).catch(function (e) {
        store.city = prev; save(); rerender();
        failToast("save your city", btn)(e);
        return false;
      });
    }
    return Promise.resolve(true);
  }
  // Nickname editing from the Me tab (2026-10-12). Onboarding was the only place
  // to set it, so a mom who typed a placeholder ("test") was stuck with it.
  // Same limits as onboarding: trimmed, 1..NICK_MAX chars, never blank. Saved to
  // store.profile + localStorage first; in real mode the whole profileDoc() goes
  // through Backend.saveProfile (merge write on her own /profiles/{uid}, which the
  // owner-only rule already allows), the same path finish-onboarding uses. On a
  // failed write the old name is restored so the UI never shows a name Firestore
  // doesn't have. Resolves with the saved name, or null if blank / it failed.
  // Posts and replies she already shared keep the author name stored on them.
  var NICK_MAX = 20;
  function cleanNick(v) { return String(v == null ? "" : v).trim().slice(0, NICK_MAX).trim(); }
  function saveNickname(value, btn) {
    var nick = cleanNick(value);
    if (!nick) return Promise.resolve(null);
    var prev = store.profile.nickname;
    store.profile.nickname = nick; save();
    var B = window.Backend;
    if (isRealMode() && B.user && store.onboarded) {
      busy(btn);
      return B.saveProfile(B.user.uid, profileDoc(), nearbyEntry()).then(function () {
        if (btn) btn.disabled = false;
        return nick;
      }).catch(function (e) {
        store.profile.nickname = prev; save(); rerender();
        failToast("save your nickname", btn)(e);
        return null;
      });
    }
    return Promise.resolve(nick);
  }
  // Firestore createdAt is null on a pending local write (serverTimestamp not yet
  // resolved); treat anything missing or odd as "just now" rather than throwing.
  function formatTime(t) {
    if (!t) return "just now";
    if (typeof t === "string") return t;
    if (typeof t === "number") { var ms = t; t = { toDate: function () { return new Date(ms); } }; }
    if (typeof t.toDate === "function") {
      var d = t.toDate();
      if (!d || isNaN(d.getTime())) return "just now";
      var diff = (Date.now() - d.getTime()) / 60000;
      if (diff < 1) return "just now";
      if (diff < 60) return Math.floor(diff) + "m";
      if (diff < 1440) return Math.floor(diff/60) + "h";
      return Math.floor(diff/1440) + "d";
    }
    return "now";
  }

  // speed-fix: the last feed, kept on this device so a cold start paints it
  // before Firebase has even loaded (replaced by the first live snapshot).
  var FEED_KEY = "momsakhi.feed.v1";
  var FEED_PHOTOS = 1500000;  // characters of photos kept: more would fill localStorage and nothing would be saved
  var savedFeed;  // parsed once per load
  function cachedFeed() {
    if (savedFeed === undefined) { try { savedFeed = JSON.parse(localStorage.getItem(FEED_KEY) || "null"); } catch (e) { savedFeed = null; } }
    return savedFeed;
  }
  // The live posts, or the saved ones for a returning member until the first live
  // snapshot. Signed out, Backend.posts is [] so the saved feed is never shown.
  function feedNow() {
    var B = window.Backend;
    if (kept.wait) return null;
    if (B.posts) return B.posts;
    return store.memberUid && (!B.user || B.user.uid === store.memberUid) ? cachedFeed() : null;
  }
  function keepFeed(posts) {
    var room = FEED_PHOTOS;
    try {
      localStorage.setItem(FEED_KEY, JSON.stringify(posts.slice(0, 30).map(function (p) {
        var c = {}; for (var k in p) c[k] = p[k];
        if (c.photo && (room -= c.photo.length) < 0) delete c.photo;
        var t = p.createdAt; c.createdAt = t && typeof t.toDate === "function" ? t.toDate().getTime() : t;
        return c;
      })));
    } catch (e) { /* quota: ignore */ }
  }
  function allPosts() {
    if (window.Backend && (window.Backend.isReal || realConfigured())) {
       return (feedNow() || []).filter(function (p) {
         p.time = formatTime(p.createdAt);
         return store.hidden.indexOf(p.id) < 0 && !isBlocked(p.author, p.uid);
       });
    }
    return store.posts.concat(D.posts).filter(function (p) {
      return store.hidden.indexOf(p.id) < 0 && !isBlocked(p.author, p.uid);
    });
  }
  // The post on screen when the feed doesn't hold it (yet): fetched by its id, so a
  // notification tap never waits for the whole feed. {id, post, done}
  var opened = null;
  function fetchOpened(id) {
    if (post(id)) return;
    var mine = opened = { id: id, post: null, done: false };
    Promise.resolve(window.Backend.getPostNow(id)).catch(function (e) { console.warn("MomSakhi: couldn't fetch the post", e); return null; }).then(function (p) {
      if (opened !== mine) return;
      var shown = !!post(id);
      mine.post = p; mine.done = true;
      if (!shown) rerender();
    });
  }
  function post(id) {
    if (window.Backend && (window.Backend.isReal || realConfigured())) {
      var arr = feedNow() || [];
      for (var i=0; i<arr.length; i++) if (arr[i].id === id) { arr[i].time = formatTime(arr[i].createdAt); return arr[i]; }
      if (!opened || opened.id !== id || !opened.post) return null;
      opened.post.time = formatTime(opened.post.createdAt);
      return opened.post;
    }
    return byId(store.posts.concat(D.posts), id);
  }
  function answersFor(p) {
    if (window.Backend && window.Backend.isReal) {
      var list = window.Backend._currentReplies || [];
      list.forEach(function(a) { a.time = formatTime(a.createdAt); });
      return list.filter(function (a) { return !isBlocked(a.author, a.uid); });
    }
    var list = (p.answers || []).concat(store.answers[p.id] || []);
    return list.filter(function (a) { return !isBlocked(a.author, a.uid); });
  }
  function momStatus(m) { return store.req[m.id] || m.status; }
  // data.js member counts ("389 moms") are fictional: demo mode only. Real mode
  // has no membership counts yet, so it never shows a made-up crowd (2026-10-12).
  function circleCount(c) { return isRealMode() ? "Open to every mom" : c.members + " moms"; }

  var ICONS = {
    bookmark: '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
    "bookmark-solid": '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" fill="currentColor"/>',
    home: '<path d="M3.5 10.5 12 3.5l8.5 7V19a1.5 1.5 0 0 1-1.5 1.5h-4.5V15h-5v5.5H5A1.5 1.5 0 0 1 3.5 19z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M8 3v4M16 3v4M3.5 10h17"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c1.4-3.6 4.3-5.5 7.5-5.5s6.1 1.9 7.5 5.5"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    more: '<circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
    share: '<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="m8.2 10.8 7.6-4.1M8.2 13.2l7.6 4.1"/>',
    send: '<path d="M4.5 12 20 4.5 14 20l-2.8-6.2z"/><path d="m11.2 13.8 3.3-3.3"/>',
    chat: '<path d="M20.5 12a8.5 8.5 0 0 1-12.3 7.6L3.5 20.5l1-4.4A8.5 8.5 0 1 1 20.5 12z"/>',
    shield: '<path d="M12 3 4.5 6v5.5c0 4.7 3.2 8.3 7.5 9.5 4.3-1.2 7.5-4.8 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    flag: '<path d="M5.5 21V4.5m0 0h11l-2.2 4 2.2 4h-11"/>',
    block: '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    eyeoff: '<path d="M3 3l18 18M10.6 6.1c.5-.1.9-.1 1.4-.1 5 0 8.5 4.5 9.5 6-.5.8-1.6 2.3-3.2 3.6M6.6 6.6C4.6 7.9 3.1 9.9 2.5 12c1 1.5 4.5 6 9.5 6 1.6 0 3-.4 4.3-1.1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    camera: '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2L9 5h6l1.5 2h2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="13" r="3.5"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    chevron: '<path d="m9 5 7 7-7 7"/>',
    edit: '<path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
    heart: '<path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.4 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/>',
    users: '<circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 19.5c1-3 3.5-4.5 6.5-4.5s5.5 1.5 6.5 4.5"/><path d="M16 5.2a3.5 3.5 0 0 1 0 6.6M18 15.2c1.7.6 2.9 2 3.5 4.3"/>',
    reset: '<path d="M4 12a8 8 0 0 1 14-5.3L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.3L4 15M4 20v-5h5"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20"/>',
    hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11m0-1V4a1.5 1.5 0 0 1 3 0v7m0-5.5a1.5 1.5 0 0 1 3 0V12m0-3.5a1.5 1.5 0 0 1 3 0V15a6 6 0 0 1-6 6h-1.5a6 6 0 0 1-4.6-2.2L5 15.5a1.6 1.6 0 0 1 2.4-2.1L8 14"/>'
  };

  // ---------------------------------------------------------------- helpers: meetups & saved
  function isSaved(id) {
    return !!(store.saved && store.saved[id]);
  }
  function allEvents() {
    var custom = (store.customEvents || []).slice();
    if (isRealMode()) return custom;
    return custom.concat(D.events || []);
  }
  function findEvent(id) {
    var evs = allEvents();
    for (var i = 0; i < evs.length; i++) {
      if (evs[i].id === id) return evs[i];
    }
    return null;
  }
  function openPhotoModal(url) {
    openSheet('<div style="text-align:center;padding:8px 0;"><img src="' + url + '" alt="Expanded photo" style="max-width:100%;max-height:75vh;border-radius:12px;object-fit:contain;display:block;margin:0 auto;"><button class="btn btn-ghost btn-block" data-act="sheet-close" style="margin-top:14px">Close</button></div>');
  }
  var PHOTO_MAX = 300000;
  function handlePhotoSelect(file) {
    if (!file) return;
    // Phones sometimes report an empty or heic type; decide by type OR file name,
    // and always tell the mom when a photo cannot be used (never fail silently).
    var okType = /^image\//.test(file.type || "") || /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(file.name || "");
    if (!okType) { toast("Please choose a photo (JPG or PNG)"); return; }
    var bad = function () { toast("Couldn't read that photo. Please try a JPG or PNG"); };
    var objUrl = (window.URL && URL.createObjectURL) ? URL.createObjectURL(file) : null;
    var done = function () { if (objUrl && URL.revokeObjectURL) URL.revokeObjectURL(objUrl); };
    var useImage = function (img) {
      try {
        var canvas = document.createElement("canvas");
        var ctx = canvas.getContext("2d");
        var maxDim = 1200;
        var width = img.naturalWidth || img.width;
        var height = img.naturalHeight || img.height;
        if (!width || !height) { bad(); return; }
        if (width > maxDim || height > maxDim) {
          if (width > height) { height = Math.round((height * maxDim) / width); width = maxDim; }
          else { width = Math.round((width * maxDim) / height); height = maxDim; }
        }
        // The photo is saved ON the post doc (no Storage bucket), so shrink until
        // it fits PHOTO_MAX; firestore.rules caps it at the same size.
        var dataUrl = "", q = 0.78;
        for (var tries = 0; tries < 12; tries++) {
          canvas.width = width;
          canvas.height = height;
          ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height); // PNG transparency -> white, not black
          ctx.drawImage(img, 0, 0, width, height);
          dataUrl = canvas.toDataURL("image/jpeg", q);
          if (dataUrl.indexOf("data:image/jpeg;base64,") !== 0) { bad(); return; }
          if (dataUrl.length <= PHOTO_MAX) break;
          width = Math.max(1, Math.round(width * 0.8)); height = Math.max(1, Math.round(height * 0.8)); q = Math.max(0.5, q - 0.06);
        }
        if (dataUrl.length > PHOTO_MAX) { toast("That photo is too big, please try another"); return; }
        if (sending.ask) { toast("Your post is already being sent, so this photo was not added"); return; }
        askDraft.photo = dataUrl;
        rerender();
      } catch (err) { bad(); } finally { done(); }
    };
    var viaReader = function () {
      var reader = new FileReader();
      reader.onerror = bad;
      reader.onload = function (e) {
        var img = new Image();
        img.onload = function () { useImage(img); };
        img.onerror = bad;
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    };
    // createImageBitmap honours EXIF orientation and decodes big camera photos
    // off-thread; fall back to <img> where it is missing or refuses the file.
    if (window.createImageBitmap) {
      window.createImageBitmap(file).then(function (bm) { useImage(bm); }, viaReader);
    } else viaReader();
  }
  function openCreateMeetupSheet() {
    if (liveOrLoading()) { if (myUid() && hasCity()) openHostSheet(); else toast("Still connecting — try again in a moment"); return; }
    var circleOptions = (D.circles || []).map(function (c) {
      return '<option value="' + c.id + '">' + c.emoji + " " + esc(c.name) + '</option>';
    }).join("");
    openSheet(
      '<h3>Host a Meetup</h3>' +
      '<p class="muted">Organize a small, casual gathering for moms near you.</p>' +
      '<div style="display:grid;gap:12px;margin-top:14px;text-align:left;">' +
        '<div class="field"><label for="new-meetup-title">Title</label>' +
        '<input class="input" id="new-meetup-title" placeholder="e.g. Chai & stroller walk" maxlength="80"></div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">' +
          '<div class="field"><label for="new-meetup-date">Date</label><input type="date" class="input" id="new-meetup-date"></div>' +
          '<div class="field"><label for="new-meetup-time">Time</label><input type="text" class="input" id="new-meetup-time" placeholder="e.g. 10:00 AM"></div>' +
        '</div>' +
        '<div class="field"><label for="new-meetup-place">Location / Place</label>' +
        '<input class="input" id="new-meetup-place" placeholder="e.g. Community Park or Cafe" maxlength="100"></div>' +
        '<div class="field"><label for="new-meetup-circle">Circle / Topic</label>' +
        '<select class="input" id="new-meetup-circle">' + circleOptions + '</select></div>' +
        '<div class="field"><label for="new-meetup-desc">Description</label>' +
        '<textarea class="input" id="new-meetup-desc" placeholder="What should moms bring? What age group?" maxlength="600" style="min-height:80px;"></textarea></div>' +
        '<div style="margin-top:10px;display:grid;gap:8px;">' +
          '<button class="btn btn-primary btn-block" data-act="save-meetup" id="save-meetup-submit">Create Meetup</button>' +
          '<button class="btn btn-ghost btn-block" data-act="sheet-close">Cancel</button>' +
        '</div>' +
      '</div>'
    );
  }

  function icon(name, cls) {
    return '<svg class="' + (cls || "") + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + "</svg>";
  }
  function logoMark(cls) {
    return '<svg class="logo-mark ' + (cls || "") + '" viewBox="0 0 64 64" aria-hidden="true">' +
      '<circle cx="32" cy="32" r="32" fill="#FCEFD3"/>' +
      '<path d="M32 13c6.5 7.5 8.5 15.5 0 28-8.5-12.5-6.5-20.5 0-28z" fill="#B9572F"/>' +
      '<path d="M13 25.5c9.5 0 16 5.5 19 15.5-10.5 1-17-4.5-19-15.5z" fill="#E8A33D"/>' +
      '<path d="M51 25.5c-9.5 0-16 5.5-19 15.5 10.5 1 17-4.5 19-15.5z" fill="#E8A33D"/>' +
      '<path d="M17 46c4.6 2.6 9.6 3.8 15 3.8S42.4 48.6 47 46" stroke="#1E4D4F" stroke-width="3.2" fill="none" stroke-linecap="round"/>' +
      "</svg>";
  }
  function googleIcon(size) {
    var sz = size || 18;
    return '<svg viewBox="0 0 24 24" width="' + sz + '" height="' + sz + '" class="google-icon" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>' +
      '<path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>' +
      '<path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z" fill="#FBBC05"/>' +
      '<path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z" fill="#EA4335"/>' +
      '</svg>';
  }
  function mandala() {
    // Concentric petal rings, drawn at low opacity behind the welcome hero.
    var s = '<svg class="mandala" viewBox="-100 -100 200 200" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true">';
    [[16, 78, 14], [12, 54, 11], [8, 32, 8]].forEach(function (ring) {
      for (var i = 0; i < ring[0]; i++) {
        var a = (360 / ring[0]) * i;
        s += '<ellipse cx="0" cy="-' + ring[1] + '" rx="' + (ring[2] * 0.55) + '" ry="' + ring[2] + '" transform="rotate(' + a + ')"/>';
      }
    });
    s += '<circle r="92"/><circle r="66"/><circle r="18"/><circle r="6" fill="currentColor"/></svg>';
    return s;
  }
  function avatar(name, hue, size) {
    if (!name) return '<span class="avatar hue-anon ' + (size || "") + '" aria-label="Anonymous mom">' + icon("user") + "</span>";
    return '<span class="avatar hue-' + (hue || "teal") + " " + (size || "") + '" aria-hidden="true">' + esc(initials(name)) + "</span>";
  }
  function switchEl(on, act, label, extra) {
    return '<button class="switch" role="switch" aria-checked="' + (on ? "true" : "false") + '" aria-label="' + esc(label) + '" data-act="' + act + '"' + (extra || "") + "></button>";
  }
  function greeting() {
    var h = new Date().getHours();
    return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
  }

  // ---------------------------------------------------------- kindness
  // Client-side demo only: a phrase list with softer alternatives. A real build
  // would use a moderation model server-side; this just shows the UX moment.
  function kindnessScan(text) {
    var lower = text.toLowerCase(), hits = [];
    D.kindness.phrases.forEach(function (p) {
      var re = new RegExp("\\b" + p.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "i");
      if (re.test(lower) && !hits.some(function (h) { return h.match.indexOf(p.match) >= 0; })) hits.push(p);
    });
    return hits;
  }
  function softenText(text, hits) {
    var curated = (D.kindness.rewrites || []).filter(function (r) { return r.from.trim() === String(text).trim(); })[0];
    if (curated) return curated.to;
    var out = text;
    hits.forEach(function (h) {
      out = out.replace(new RegExp("\\b" + h.match.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "gi"), h.softer);
    });
    return out;
  }
  function highlight(text, hits, tag) {
    var out = esc(text);
    hits.forEach(function (h) {
      var src = tag === "ins" ? h.softer : h.match;
      out = out.replace(new RegExp("\\b(" + esc(src).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")\\b", "gi"), "<" + tag + ">$1</" + tag + ">");
    });
    return out;
  }
  function nudgeHtml(text, hits, scope) {
    var softened = softenText(text, hits);
    return '<div class="nudge" id="' + scope + '-nudge" role="alert">' +
      '<div class="nudge-head"><span class="ni">💛</span><b>Kindness check</b></div>' +
      "<p>This might land harder than you mean. Moms here are often having a tough day — " +
      "could you say it a little more gently?</p>" +
      '<p class="tiny" style="margin-top:8px">Words that may sting: ' + hits.map(function (h) { return "<mark>" + esc(h.match) + "</mark>"; }).join(" ") + "</p>" +
      '<div class="suggest"><span class="tiny">Suggested</span><br>' + highlight(softened, hits, "ins") + "</div>" +
      '<div class="nudge-actions">' +
      '<button class="btn btn-primary btn-sm" data-act="kind-use" data-scope="' + scope + '" id="' + scope + '-kind-use">Use kinder wording</button>' +
      '<button class="btn btn-ghost btn-sm" data-act="kind-edit" data-scope="' + scope + '">Edit myself</button>' +
      "</div>" +
      '<button class="skip" data-act="kind-skip" data-scope="' + scope + '">Post as is</button>' +
      "</div>";
  }

  // Client-side demo only: A real launch needs server-side moderation + trained human review.
  var WORRY_PHRASES = ["kill myself", "end my life", "want to die", "hurt myself", "hurt my baby", "better off without me", "can't go on", "no reason to live"];
  function worryingScan(text) {
    var lower = String(text).toLowerCase();
    for (var i = 0; i < WORRY_PHRASES.length; i++) {
      if (lower.indexOf(WORRY_PHRASES[i]) >= 0) return true;
    }
    return false;
  }

    function deriveCountry(cityStr) {
    if (!cityStr) return null;
    var parts = cityStr.split(',');
    var last = parts[parts.length - 1].trim().toLowerCase();
    
    var aliases = {
      'usa': 'US', 'us': 'US', 'united states': 'US',
      'uk': 'UK', 'united kingdom': 'UK', 'england': 'UK',
      'uae': 'UAE', 'united arab emirates': 'UAE',
      'canada': 'CA',
      'australia': 'AU',
      'singapore': 'SG',
      'germany': 'DE',
      'new zealand': 'NZ', 'nz': 'NZ',
      'qatar': 'QA',
      'india': 'IN'
    };
    if (aliases[last]) return aliases[last];
    
    var indiaCities = ["mumbai", "delhi", "bengaluru", "hyderabad", "chennai", "kolkata", "pune", "ahmedabad", "jaipur", "lucknow", "chandigarh", "kochi", "indore", "bhubaneswar", "noida", "gurugram", "navi mumbai", "thane", "surat", "nagpur", "coimbatore", "visakhapatnam", "goa", "thiruvananthapuram"];
    if (indiaCities.indexOf(last) >= 0 || indiaCities.indexOf(parts[0].trim().toLowerCase()) >= 0) return 'IN';
    if (last === 'singapore') return 'SG';
    return null;
  }

  var HELPLINES = {
    'IN': {
      name: "India",
      sheetHtml: 'Tele-MANAS: 14416<br>KIRAN: 1800-599-0019',
      html: '<div class="settings-group"><h3>Tele-MANAS (Govt of India)</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7 &middot; Pan-India mental health support</p><div class="card"><a class="link-row" href="tel:14416" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 14416</span>' + icon("chevron") + '</a><a class="link-row" href="tel:18008914416" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1-800-891-4416</span>' + icon("chevron") + '</a></div></div>' +
            '<div class="settings-group"><h3>KIRAN Helpline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Mental health rehabilitation</p><div class="card"><a class="link-row" href="tel:18005990019" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1800-599-0019</span>' + icon("chevron") + '</a></div></div>',
      em: '112'
    },
    'US': {
      name: "USA",
      sheetHtml: 'National Maternal Mental Health Hotline: 1-833-852-6262<br>988 Suicide & Crisis Lifeline: 988',
      html: '<div class="settings-group"><h3>National Maternal Mental Health Hotline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call or text 1-833-TLC-MAMA &middot; 24/7 &middot; English &amp; Spanish</p><div class="card"><a class="link-row" href="tel:18338526262" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1-833-852-6262</span>' + icon("chevron") + '</a><a class="link-row" href="sms:18338526262" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text 1-833-852-6262</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>988 Suicide & Crisis Lifeline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call, text or chat &middot; 24/7 &middot; Spanish available</p><div class="card"><a class="link-row" href="tel:988" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 988</span>' + icon("chevron") + '</a><a class="link-row" href="sms:988" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text 988</span>' + icon("chevron") + '</a><a class="link-row" href="https://chat.988lifeline.org/" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Chat online at 988lifeline.org</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>Postpartum Support International</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Leave a message any day — they reply 8am–11pm ET.</p><div class="card"><a class="link-row" href="tel:18009444773" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1-800-944-4773 (#1 Español, #2 English)</span>' + icon("chevron") + '</a><a class="link-row" href="sms:18009444773&body=HELP" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text &ldquo;Help&rdquo; to 800-944-4773 (English)</span>' + icon("chevron") + '</a><a class="link-row" href="sms:19712037773" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Texto en espa&ntilde;ol: 971-203-7773</span>' + icon("chevron") + '</a></div></div>',
      em: '911'
    },
    'UK': {
      name: "UK",
      sheetHtml: 'PANDAS UK: 0808 1961 776<br>NHS: 111 | Samaritans: 116 123',
      html: '<div class="settings-group"><h3>PANDAS UK (Perinatal Mental Health)</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; Free helpline every day 11am-10pm</p><div class="card"><a class="link-row" href="tel:08081961776" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 0808 1961 776</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>NHS 111</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Non-emergency medical advice</p><div class="card"><a class="link-row" href="tel:111" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 111</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>Samaritans</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7 &middot; Free</p><div class="card"><a class="link-row" href="tel:116123" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 116 123</span>' + icon("chevron") + '</a></div></div>',
      em: '999'
    },
    'CA': {
      name: "Canada",
      sheetHtml: '988 Suicide Crisis Helpline: 988',
      html: '<div class="settings-group"><h3>988 Suicide Crisis Helpline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call or text &middot; 24/7</p><div class="card"><a class="link-row" href="tel:988" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 988</span>' + icon("chevron") + '</a><a class="link-row" href="sms:988" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text 988</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>Postpartum Support International</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Leave a message any day — they reply 8am–11pm ET.</p><div class="card"><a class="link-row" href="tel:18009444773" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1-800-944-4773 (#1 Español, #2 English)</span>' + icon("chevron") + '</a><a class="link-row" href="sms:18009444773&body=HELP" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text &ldquo;Help&rdquo; to 800-944-4773 (English)</span>' + icon("chevron") + '</a></div></div>',
      em: '911'
    },
    'AU': {
      name: "Australia",
      sheetHtml: 'PANDA: 1300 726 306<br>Lifeline: 13 11 14',
      html: '<div class="settings-group"><h3>PANDA (Perinatal Anxiety & Depression)</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; Mon-Sat &middot; Support for parents</p><div class="card"><a class="link-row" href="tel:1300726306" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1300 726 306</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>Lifeline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call or text &middot; 24/7 &middot; Crisis support</p><div class="card"><a class="link-row" href="tel:131114" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 13 11 14</span>' + icon("chevron") + '</a><a class="link-row" href="sms:0477131114" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text 0477 13 11 14</span>' + icon("chevron") + '</a></div></div>',
      em: '000'
    },
    'UAE': {
      name: "UAE",
      sheetHtml: 'Estijaba Helpline: 800-1717',
      html: '<div class="settings-group"><h3>Estijaba Helpline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; Mental health support</p><div class="card"><a class="link-row" href="tel:8001717" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 800-1717</span>' + icon("chevron") + '</a></div></div>',
      em: '999 (Ambulance 998)'
    },
    'SG': {
      name: "Singapore",
      sheetHtml: 'Samaritans of Singapore (SOS): 1-767<br>IMH Helpline: 6389-2222',
      html: '<div class="settings-group"><h3>Samaritans of Singapore (SOS)</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7</p><div class="card"><a class="link-row" href="tel:1767" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1-767</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>IMH Mental Health Helpline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7</p><div class="card"><a class="link-row" href="tel:63892222" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 6389-2222</span>' + icon("chevron") + '</a></div></div>',
      em: '995'
    },
    'DE': {
      name: "Germany",
      sheetHtml: 'TelefonSeelsorge: 0800 111 0 111',
      html: '<div class="settings-group"><h3>TelefonSeelsorge</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7 &middot; Free and confidential</p><div class="card"><a class="link-row" href="tel:08001110111" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 0800 111 0 111</span>' + icon("chevron") + '</a><a class="link-row" href="tel:08001110222" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 0800 111 0 222</span>' + icon("chevron") + '</a></div></div>',
      em: '112'
    },
    'NZ': {
      name: "New Zealand",
      sheetHtml: '1737 Need to talk?: 1737<br>PlunketLine: 0800 933 922',
      html: '<div class="settings-group"><h3>1737 Need to talk?</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call or text &middot; 24/7</p><div class="card"><a class="link-row" href="tel:1737" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 1737</span>' + icon("chevron") + '</a><a class="link-row" href="sms:1737" style="text-decoration:none;color:inherit">' + icon("chat") + '<span class="grow">Text 1737</span>' + icon("chevron") + '</a></div></div><div class="settings-group"><h3>PlunketLine</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Call &middot; 24/7 &middot; Advice for parents</p><div class="card"><a class="link-row" href="tel:0800933922" style="text-decoration:none;color:inherit">' + icon("phone") + '<span class="grow">Call 0800 933 922</span>' + icon("chevron") + '</a></div></div>',
      em: '111'
    }
  };

  function showSafetySheet(postCbAction) {
    var ccode = store.safetyCountry || deriveCountry(store.city || (store.profile && store.profile.city));
    var cinfo = HELPLINES[ccode];
    var sheetNumbers = cinfo ? cinfo.sheetHtml : 'Search for mental health support in your country at findahelpline.com';
    var html = '<div style="padding:10px">' +
      '<div style="text-align:center;margin-bottom:16px"><span style="font-size:32px">🤍</span></div>' +
      '<h3 style="text-align:center;margin-bottom:8px">It sounds like you\'re carrying a lot right now. You deserve support right away.</h3>' +
      '<p class="tiny" style="text-align:center;margin-bottom:24px">' + sheetNumbers + '</p>' +
      '<button class="btn btn-primary btn-block" data-act="sheet-close-then-safety" style="margin-bottom:12px">Talk to someone now</button>' +
      '<button class="btn btn-ghost btn-block" data-act="' + postCbAction + '">Post to the circle</button>' +
      '</div>';
    openSheet(html);
  }

// ---------------------------------------------------------- components
  // Reactions. DEMO mode: counts are fictional data.js numbers + her local toggle.
  // REAL mode (2026-10-09, "other moms don't see my hug"): counts are the shared
  // reactions.{r} counters on the Firestore post/reply doc (they already include
  // her own reaction), and pressed state comes from her Firestore markers. See
  // Backend.setReaction and the reactions block in firestore.rules.
  var reactState = { mine: null, pending: {} }; // mine: markers from Firestore (null = not loaded yet); pending: key -> wanted state while a write is in flight
  function isReacted(k) {
    if (!isRealMode()) return !!store.reacted[k];
    if (reactState.pending[k] !== undefined) return reactState.pending[k];
    if (reactState.mine) return !!reactState.mine[k];
    var B = window.Backend;
    return !!(B.user && store.reactedLiveUid === B.user.uid && store.reactedLive[k]);
  }
  function reactCount(counts, r, on) {
    if (isRealMode()) return Math.max(0, +(counts || {})[r.id] || 0);
    return ((counts || {})[r.id] || 0) + (on ? 1 : 0);
  }
  function reactBtnInner(r, n) { return '<span class="e">' + r.emoji + "</span>" + r.label + (n ? " · " + n : ""); }
  function reactionBar(key, counts) {
    return D.reactions.map(function (r) {
      var on = isReacted(key + ":" + r.id);
      var n = reactCount(counts, r, on);
      return '<button class="react" data-act="react" data-key="' + key + '" data-r="' + r.id + '" aria-pressed="' + on + '" aria-label="' + r.label + " (" + n + ')">' +
        reactBtnInner(r, n) + "</button>";
    }).join("");
  }
  // Counts for a reaction-bar key: "<postId>" or "<postId>/<replyId>" (real mode).
  function liveCountsFor(key) {
    var i = key.indexOf("/");
    if (i < 0) { var p = post(key); return (p && p.reactions) || {}; }
    var rid = key.slice(i + 1), reps = window.Backend._currentReplies || [];
    for (var j = 0; j < reps.length; j++) if (reps[j].id === rid) return reps[j].reactions || {};
    return {};
  }
  // Minimal DOM patch: rewrites only reaction buttons whose state changed, so a
  // live update never re-renders the screen (open reply draft, focus and scroll
  // stay exactly as they were). Real mode only; demo buttons patch themselves.
  function patchReactions() {
    if (!isRealMode()) return;
    var screen = $("#screen"); if (!screen) return;
    var btns = screen.querySelectorAll(".react[data-key]");
    var byR = {}; D.reactions.forEach(function (r) { byR[r.id] = r; });
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i], key = b.getAttribute("data-key"), r = byR[b.getAttribute("data-r")];
      if (!r) continue;
      var on = isReacted(key + ":" + r.id), n = reactCount(liveCountsFor(key), r, on);
      var label = r.label + " (" + n + ")";
      if (b.getAttribute("aria-pressed") !== String(on)) b.setAttribute("aria-pressed", on);
      if (b.getAttribute("aria-label") !== label) { b.setAttribute("aria-label", label); b.innerHTML = reactBtnInner(r, n); }
    }
  }
  function postCard(p, opts) {
    opts = opts || {};
    // Firestore posts may have no reactions map yet and may name an unknown circle;
    // fall back instead of throwing, which would blank the whole feed.
    var c = p.circle ? circle(p.circle) : null;
    var name = p.anon ? "Anonymous mom" : (p.author || "Mom");
    var count = (window.Backend && window.Backend.isReal) ? (p.replyCount || 0) : answersFor(p).length;
    var timeStr = esc(p.time) + (p.editedAt ? " <span style='opacity:0.8'>(edited)</span>" : "");
    var saved = isSaved(p.id);
    return '<article class="card post ' + (opts.full ? "" : "clickable") + '" ' + (opts.full ? "" : 'data-href="#q/' + p.id + '"') + ' id="post-' + p.id + '">' +
      '<div class="post-head">' + avatar(p.anon ? null : p.author, p.hue) +
      '<div class="who"><b>' + esc(name) + "</b><span>" + esc(p.meta) + " · " + timeStr + "</span></div>" +
      '<button class="icon-btn save-btn" data-act="toggle-save" data-id="' + p.id + '" aria-label="' + (saved ? "Unsave post" : "Save post") + '" aria-pressed="' + saved + '" style="margin-right:2px;' + (saved ? "color:var(--terracotta);" : "") + '">' + icon(saved ? "bookmark-solid" : "bookmark") + "</button>" +
      '<button class="icon-btn" data-act="post-menu" data-id="' + p.id + '" aria-label="More options">' + icon("more") + "</button>" +
      "</div>" +
      '<div class="post-tagrow" style="display:flex;gap:6px;margin-bottom:8px">' +
      (opts.full || !c ? "" : '<a class="tag" style="text-decoration:none" href="#circle/' + c.id + '">' + c.emoji + " " + esc(c.name) + "</a>") +
      (p.intent === "vent" ? '<span class="tag marigold">\ud83e\udec2 Just venting</span>' : "") +
      (p.intent === "advice" ? '<span class="tag teal">\u2753 Question</span>' : "") +
      (p.intent === "experience" ? '<span class="tag plum">\ud83c\udf31 Experience</span>' : "") +
      ('<button class="icon-btn share-btn" data-act="share-post" data-id="' + p.id + '" aria-label="' + (p.intent === "experience" ? "Share this tip" : "Share this post") + '" style="margin-left:auto;width:30px;height:30px;padding:5px;box-shadow:none;background:transparent">' + icon("share") + "</button>") +
      '</div>' +
      "<h3>" + esc(p.title) + "</h3>" +
      (p.body ? '<p class="body ' + (opts.full ? "" : "clamp") + '">' + esc(p.body) + "</p>" : "") +
      (p.photo ? '<div class="post-photo-wrap" style="margin-top:10px;border-radius:12px;overflow:hidden;cursor:pointer;" data-act="expand-photo" data-url="' + esc(p.photo) + '"><img src="' + esc(p.photo) + '" alt="Attached photo" class="post-photo" style="width:100%;max-height:420px;object-fit:cover;display:block;border-radius:12px;"></div>' : "") +
      '<div class="post-foot">' + reactionBar(p.id, p.reactions || {}) +
      (opts.full ? "" : '<span class="replies-count">' + icon("chat") + count + "</span>") +
      "</div></article>";
  }
  // Real mode: a block hides HER posts, replies and Nearby entry from you, not yours from her.
  function blockNote() { return isRealMode() ? "You won't see them here or in Nearby" : "They won't see you or be able to message you"; }
  function emptyState(emoji, title, text) {
    return '<div class="empty-answers"><div class="ea">' + emoji + '</div><b>' + title + '</b><p class="tiny" style="margin-top:4px">' + text + "</p></div>";
  }

  // ---------------------------------------------------------------- views
  var V = {};

  // ------------------------------------------- in-app browser (webview) card
  // Google refuses OAuth inside embedded webviews (403 disallowed_useragent), so
  // a mom who taps the link inside Instagram/Facebook/etc. could never sign in.
  // We warn ONLY on browsers with a UA marker. 2026-10-14 (a beta mom invited by
  // WhatsApp couldn't sign in): WhatsApp, Telegram, Twitter/X and Pinterest are
  // matched on their app token. Usually these apps hand links to Chrome Custom
  // Tabs / SFSafariViewController, whose UA is plain Chrome/Safari with no token,
  // so those are NOT warned (Google sign-in works there); only a webview that
  // names the app is. Generic Android WebView ("; wv)") is matched: Google
  // blocks it too. "GSA/" (the Google app) is deliberately NOT matched.
  // The same card also appears after a sign-in error that means "webview"
  // (signInBlocked), which covers in-app browsers we can't recognise.
  var IAB_RE = /FBAN|FBAV|FB_IAB|Instagram|LinkedInApp|Snapchat|musical_ly|TikTok|BytedanceWebview|Line\/|WhatsApp|Telegram|Twitter|Pinterest|; wv\)/;
  var signInBlocked = false;
  function inAppBrowser(ua) {
    ua = ua || "";
    if (/MomSakhiApp\//.test(ua)) return null; // our own Android app: native sign-in
    if (!IAB_RE.test(ua)) return null;
    var name = /Instagram/.test(ua) ? "Instagram"
      : /Messenger|MESSENGER/.test(ua) ? "Messenger"
      : /FBAN|FBAV|FB_IAB/.test(ua) ? "Facebook"
      : /LinkedInApp/.test(ua) ? "LinkedIn"
      : /Snapchat/.test(ua) ? "Snapchat"
      : /musical_ly|TikTok|BytedanceWebview/.test(ua) ? "TikTok"
      : /Line\//.test(ua) ? "LINE"
      : /WhatsApp/.test(ua) ? "WhatsApp"
      : /Telegram/.test(ua) ? "Telegram"
      : /Twitter/.test(ua) ? "X (Twitter)"
      : /Pinterest/.test(ua) ? "Pinterest" : "";
    return { name: name, os: /Android/.test(ua) ? "android" : isIOS(ua) ? "ios" : "other" };
  }
  function isWebviewAuthError(e) {
    var code = (e && e.code) || "", msg = (e && e.message) || "";
    return ["auth/disallowed-useragent", "auth/web-storage-unsupported",
            "auth/operation-not-supported-in-this-environment"].indexOf(code) >= 0 ||
      /disallowed.useragent/i.test(msg);
  }
  // The page's own address (no #route), built from location so it is never
  // hardcoded: https://momsakhi.com/ on Pages, localhost locally.
  function appLink(loc) {
    return (loc.origin || (loc.protocol + "//" + loc.host)) + loc.pathname;
  }
  // Android: hand the page to Chrome. e.g.
  // intent://momsakhi.com/#Intent;scheme=https;package=com.android.chrome;end
  // `thread` (optional, a validReturn() #q/<id>) is kept: Android's Intent.parseUri
  // splits at the LAST "#Intent;", so "...#q/<id>#Intent;..." keeps #q/<id> as the
  // target URL's fragment. S.browser_fallback_url (documented) carries the full
  // link, thread included, for when Chrome is not installed. Both are safe
  // because validReturn() only allows [#A-Za-z0-9_/-].
  function chromeIntentUrl(loc, thread) {
    var scheme = String(loc.protocol || "https:").replace(":", "");
    var t = validReturn(thread) ? thread : "";
    var full = scheme + "://" + loc.host + loc.pathname + (loc.search || "") + t;
    return "intent://" + loc.host + loc.pathname + (loc.search || "") + t +
      "#Intent;scheme=" + scheme + ";package=com.android.chrome;S.browser_fallback_url=" +
      encodeURIComponent(full) + ";end";
  }
  // The thread to keep: the current #q/<id>, else the one invite-return remembered.
  function threadHash() {
    var h = (window.location.hash || "");
    return validReturn(h) ? h : peekReturn();
  }
  // Warn up front only for a browser that NAMES an app (Instagram, Facebook...).
  // Generic "; wv)" stays as before: card only after a failed sign-in.
  function namedInApp(ua) {
    var iab = inAppBrowser(ua);
    return !!(iab && iab.name);
  }
  function inAppCard() {
    var ua = nav().userAgent || "";
    if (!signInBlocked && !namedInApp(ua)) return "";
    var iab = inAppBrowser(ua);
    var os = iab ? iab.os : (/Android/.test(ua) ? "android" : isIOS(ua) ? "ios" : "other");
    var where = iab && iab.name ? esc(iab.name) + "'s" : "this app's";
    var loc = window.location, thread = threadHash(), link = appLink(loc) + thread;
    var step = os === "ios" ? "Tap <b>⋯</b> (top right), then <b>Open in Safari</b>."
      : os === "android" ? "Tap <b>Open in Chrome</b> below, or <b>⋮</b> then <b>Open in browser</b>."
      : "Copy the link and open it in Chrome or Safari.";
    return '<div class="card iab-card" id="iab-card" role="alert">' +
      "<b>To sign in, open " + esc(BRAND.name) + " in Chrome or Safari</b>" +
      "<span>Google doesn't allow sign-in inside " + where + " built-in browser.</span>" +
      '<span class="iab-step">' + step + "</span>" +
      '<input class="input iab-link" id="iab-link" readonly value="' + esc(link) + '" aria-label="' + esc(BRAND.name) + ' link">' +
      '<div class="iab-actions"><button class="btn btn-primary btn-sm" data-act="copy-app-link" id="iab-copy">Copy link</button>' +
      (os === "android" ? '<a class="btn btn-ghost btn-sm" id="iab-chrome" href="' + esc(chromeIntentUrl(loc, thread)) + '">Open in Chrome</a>' : "") +
      "</div></div>";
  }
  function showSignInBlocked() {
    signInBlocked = true;
    if (parseHash().name !== "welcome") go("#welcome"); else render(true);
    var card = $("#iab-card"); if (card && card.scrollIntoView) card.scrollIntoView({ block: "center" });
  }

  // 2026-10-14: a Google sign-in failure must never be silent or cryptic. Pure
  // (tests call it): Firebase error -> a kind sentence that says what to do.
  // Webview errors never get here -- they show the in-app-browser card instead.
  // popup-blocked only arrives if Backend's redirect fallback failed too.
  var SIGNIN_POPUP_CODES = ["auth/popup-closed-by-user", "auth/popup-blocked", "auth/cancelled-popup-request", "auth/user-cancelled"];
  function isSigningIn() {
    try { return sessionStorage.getItem("momsakhi_signing_in") === "1"; } catch (_) { return false; }
  }
  function signInFailMessage(e) {
    var code = (e && e.code) || "";
    if (SIGNIN_POPUP_CODES.indexOf(code) >= 0)
      return "The Google sign-in window closed before it finished. Tap Continue with Google again and allow the pop-up.";
    if (/^cancelled\b/.test(errCode(e))) // Android app: she pressed Back on Google's screen
      return "Google sign-in was cancelled. Tap Continue with Google when you're ready.";
    if (code === "auth/network-request-failed" || (typeof navigator !== "undefined" && navigator.onLine === false))
      return "We couldn't reach Google. Check your internet connection, then tap Continue with Google again.";
    if (typeof navigator !== "undefined" && /MomSakhiApp\//.test(navigator.userAgent || ""))
      return "Sign-in didn't work (" + errCode(e) + "). Tap Continue with Google again. If it keeps failing, open your phone's Settings > Google, check your account, and try once more.";
    return "Sign-in didn't work (" + errCode(e) + "). Try opening this link in Chrome or Safari.";
  }
  // Last failure, shown as a card on welcome / the sign-in step until she taps
  // Google again (a toast alone disappears after 2.6s and is easy to miss).
  var signInError = "";
  function signInErrorCard() {
    return signInError ? '<div class="card iab-card signin-error" id="signin-error" role="alert"><b>Let\u2019s try that again</b><span>' + esc(signInError) + "</span></div>" : "";
  }
  function showSignInFailed(e, btn) {
    console.error("MomSakhi: Google sign-in failed", e);
    if (btn) btn.disabled = false;
    signInError = signInFailMessage(e);
    var at = parseHash().name;
    if (at === "welcome" || at === "onboard/verify") render(true); else go("#welcome");
    var card = $("#signin-error"); if (card && card.scrollIntoView) card.scrollIntoView({ block: "center" });
    toast(signInError);
  }

  V.welcome = function () {
    // Live-site wording and Google-only buttons even before Backend.ready, so a
    // signed-out mom never sees the demo phone path flash (deeplink-signedout).
    var isRealMode = function () { return liveOrLoading(); };
    return { tab: null, html:
      '<div class="welcome view">' +
      '<div class="toran" aria-hidden="true"></div>' + mandala() +
      '<div class="welcome-hero">' + welcomeInvite() + returnNote() +
      '<div class="logo">' + logoMark() + '<span class="logo-word" style="font-size:28px">' + esc(BRAND.name) + "</span></div>" +
      "<h1>" + esc(BRAND.tagline).replace("sakhi", "<em>sakhi</em>") + "</h1>" +
      '<p class="sakhi-note"><b>Sakhi</b> (सखी) means a close friend — no judgement, just moms.</p>' +
      "<p>" + esc(BRAND.blurb) + "</p>" +      '<p style="font-weight: 500; font-size: 15px; margin-top: 12px; color: var(--ink);">Share anything. No judgment. You don\'t have to carry it alone.</p></div>' +
      '<div class="welcome-cta">' +
      '<div class="welcome-cta-header"><h3>Join the circle</h3><p>For moms · Kind · Moderated</p></div>' +
      signInErrorCard() + inAppCard() +
      (isRealMode() && isSigningIn() && !signInError ?
        '<button class="btn btn-google btn-block" id="google-signin" disabled style="opacity:0.85">' + googleIcon(20) + "<span>Signing you in…</span></button>" :
        '<button class="btn btn-google btn-block" data-act="google-signin" id="google-signin">' + googleIcon(20) + "<span>Continue with Google</span></button>") +
      // 2026-10-14: real mode is Google-only. The phone path was a demo leftover
      // (fake number + fake code) that dead-ended a real beta mom, and "I already
      // have an account" skipped sign-in altogether. The prototype keeps both.
      (isRealMode() ? "" : '<div class="auth-divider"><span>or</span></div>' +
      '<button class="btn btn-primary btn-block" data-act="start-phone-onboard" id="get-started">Continue with phone</button>' +
      '<button class="btn btn-ghost btn-block" data-act="skip-onboarding" id="have-account">I already have an account</button>') +
      '<p class="tiny" style="margin-bottom:8px;font-weight:600">Moms supporting moms — not a replacement for your doctor or therapist.</p>' +
      '<p class="tiny terms-line" id="welcome-terms">By continuing you agree to our <a href="#privacy" id="welcome-privacy">Terms &amp; Privacy</a>.</p>' +
      '<p class="tiny" id="welcome-mode-line">' + (isRealMode() ? "Open beta · sign in with Google to join" : "Prototype · all people, posts and places are fictional demo data") + '</p>' +
      "</div>" +
      '<div class="promise">' +
      promiseRow("🤍", "var(--plum-soft)", "A space for moms", "A moderated community — please keep it kind") +
      promiseRow("🫶", "var(--peach)", "Anonymous when you need it", "Other moms see \u201cAnonymous mom\u201d instead of your name") +
      promiseRow("📍", "var(--teal-soft)", "Moms near you", isRealMode() ? "Meetups in your city · hosted by moms" : "Meetups in your city · add it whenever you like") +
      "</div></div>" };
  };
  // Signed-out mom who arrived via an invite link: tell her the code is waiting.
  // 2026-10-14 open beta: no code is needed any more, so no banner (an old
  // ?invite= link just opens the welcome screen like any other visit).
  function returnNote() {
    if (!liveOrLoading() || !peekReturn()) return "";
    return '<div class="card invite-banner" id="welcome-return" role="status"><span aria-hidden="true">\ud83d\udc8c</span><div><b>Sign in to read and reply to this mom\u2019s question</b>' +
      "<span>We\u2019ll bring you right back to it.</span></div></div>";
  }
  function welcomeInvite() {
    var code = pendingInvite();
    if (!isRealMode() || !code || !gateOn()) return "";
    return '<div class="card invite-banner" id="welcome-invite" role="status"><span aria-hidden="true">\ud83d\udc8c</span><div><b>You\u2019ve been invited!</b>' +
      "<span>Your invite code <b>" + esc(code) + "</b> will be used after you sign in.</span></div></div>";
  }

  // The closed-beta gate (render() shows this for a signed-in non-member, whatever
  // the route; see gateOn()). Prefilled from the ?invite= link when there was one.
  V.invite = function () {
    var B = window.Backend, u = B && B.user;
    var head = '<div class="view invite-view"><div class="ob">' + '<div class="logo" style="justify-content:center;margin-bottom:6px">' + logoMark() + '<span class="logo-word" style="font-size:24px">' + esc(BRAND.name) + "</span></div>";
    if (!u || access.uid !== u.uid || access.status === "checking") {
      return { tab: null, html: head + '<h1 id="invite-checking">Checking your invite\u2026</h1><p class="lead">Just a moment.</p></div></div>' };
    }
    var val = access.code || pendingInvite();
    var fromLink = inviteFromLink() && val && val === pendingInvite() && !access.error;
    
    var wlHTML = store.waitlisted ?
      '<div class="card" style="text-align:center;padding:24px;margin-top:16px"><h3 style="margin-bottom:8px">You\u2019re on the list \ud83d\udc9c</h3><p class="muted" style="margin-bottom:0">We\u2019ll send you an invite soon.</p></div>' :
      '<div class="card" style="margin-top:16px;padding:16px"><h3 style="margin-bottom:12px;font-size:16px">Request an invite</h3>' +
      '<div class="field"><label for="wl-name">Name or nickname</label><input class="input" id="wl-name" placeholder="E.g. Priya" maxlength="50" value="' + esc(u.displayName || "") + '"></div>' +
      '<div class="field"><label for="wl-city">City (optional)</label><input class="input" id="wl-city" placeholder="E.g. Delhi" maxlength="50"></div>' +
      '<div class="field"><label for="wl-note">How did you hear about us? (optional)</label><input class="input" id="wl-note" maxlength="100"></div>' +
      '<button class="btn btn-primary btn-block" data-act="wl-submit" id="wl-submit"' + (access.busy ? " disabled" : "") + '>Request invite</button></div>';

    return { tab: null, html: head +
      '<h1 style="margin-bottom:8px">Welcome</h1>' +
      '<p class="lead" style="font-weight:500;color:var(--ink);margin-bottom:12px">Share anything. No judgment. You don\'t have to carry it alone.</p>' +
      '<p class="lead" style="margin-bottom:24px">' + esc(BRAND.name) + " is invite-only during the beta. Ask the mom who invited you for her code or link.</p>" +
      '<div class="card" style="padding:16px">' +
      '<div class="field" style="margin-bottom:12px"><label for="invite-code">Invite code</label>' +
      '<input class="input invite-input" id="invite-code" data-input="invite-code" value="' + esc(val) + '" placeholder="SAKHI-7F3KQ9" maxlength="24" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go"' + (access.busy ? " disabled" : "") + ">" +
      (fromLink ? '<p class="hint" id="invite-from-link">Filled in from your invite link \ud83d\udc8c</p>' : "") +
      (access.error ? '<p class="invite-error" id="invite-error" role="alert">' + esc(access.error) + "</p>" : "") + "</div>" +
      '<button class="btn btn-primary btn-block" data-act="invite-redeem" id="invite-submit"' + (access.busy || !val ? " disabled" : "") + ">" + (access.busy ? "Checking\u2026" : "Join " + esc(BRAND.name)) + "</button></div>" +
      wlHTML +
      '<p class="tiny" style="text-align:center;margin-top:24px">An invite code only lets you in \u2014 it isn\u2019t a check of who you are. <a href="#privacy" id="invite-privacy">Privacy &amp; Terms</a></p>' +
      '<p class="tiny" style="text-align:center">Signed in as ' + esc(u.email || "your Google account") + ' \u00b7 <button class="link" data-act="sign-out" id="invite-signout">Sign out</button></p>' +
      "</div></div>" };
  };
  function promiseRow(emoji, bg, title, sub) {
    return '<div class="card promise-row"><span class="pi" style="background:' + bg + '">' + emoji + "</span><div><b>" + title + "</b><span>" + sub + "</span></div></div>";
  }
  function steps(n) {
    return '<div class="ob-steps" aria-label="Step ' + n + ' of 3">' + [1, 2, 3].map(function (i) { return "<i class=\"" + (i <= n ? "on" : "") + "\"></i>"; }).join("") + "</div>";
  }
  function obBack(to) {
    return '<div class="backbar"><button class="icon-btn" data-act="go" data-to="' + to + '" aria-label="Back">' + icon("back") + '</button><span class="title"></span></div>';
  }

  // Step 1 is optional: Continue works with an empty box and "Skip for now" clears
  // it. The city is only needed for meetups; cityGate() asks again there.
  V["onboard/city"] = function () {
    return { tab: null, html:
      '<div class="view">' + obBack("#welcome") + '<div class="ob">' + steps(1) +
      "<h1>Where are you, mama?</h1>" +
      '<p class="lead">Optional — you only need a city to join meetups and find moms nearby. You can add or change it anytime from Me.</p>' +
      cityField("city-input", 'Your city <span class="tiny">(optional)</span>', "Pick a suggestion or type your own city, town or area.") +
      '<div class="ob-foot"><button class="btn btn-primary btn-block" data-act="city-continue" id="city-continue">Continue</button>' +
      '<button class="btn btn-ghost btn-block" data-act="city-skip" id="city-skip" style="margin-top:8px">Skip for now</button></div>' +
      "</div></div>" };
  };

  V["onboard/about"] = function () {
    var p = store.profile;
    var stageChips = D.stages.map(function (s) {
      return '<button class="chip" data-act="toggle-stage" data-v="' + esc(s) + '" aria-pressed="' + (p.stages.indexOf(s) >= 0) + '">' + icon("check", "check") + esc(s) + "</button>";
    }).join("");
    var langChips = D.languages.map(function (l) {
      return '<button class="chip" data-act="toggle-lang" data-v="' + esc(l) + '" aria-pressed="' + (p.langs.indexOf(l) >= 0) + '">' + icon("check", "check") + esc(l) + "</button>";
    }).join("");
    return { tab: null, html:
      '<div class="view">' + obBack("#onboard/city") + '<div class="ob">' + steps(2) +
      "<h1>A little about you</h1>" +
      '<p class="lead">Only what you choose to share. You can change this anytime.</p>' +
      '<div class="field"><label for="nick">Pick a nickname</label>' +
      '<input class="input" id="nick" maxlength="20" value="' + esc(p.nickname) + '" autocomplete="off" data-input="nick">' +
      '<p class="hint">No need for your real name — most moms here don\'t use it.</p></div>' +
      '<div class="card toggle-row" style="margin-top:16px"><div class="grow"><b>Post anonymously by default</b><span>You can switch it per post</span></div>' + switchEl(p.anonByDefault, "toggle-anon-default", "Post anonymously by default") + "</div>" +
      '<div class="field"><span class="label">Your kids\' stages</span><div class="chips">' + stageChips + "</div></div>" +
      '<div class="field"><span class="label">Languages you speak</span><div class="chips">' + langChips + "</div></div>" +
      '<div class="ob-foot"><button class="btn btn-primary btn-block" data-act="go" data-to="#onboard/verify" id="about-continue"' + (p.nickname.trim() ? "" : " disabled") + ">Continue</button></div>" +
      "</div></div>" };
  };

  V["onboard/verify"] = function () {
    var v = store.verify;
    var real = isRealMode();
    // Real mode trusts only the live Firebase user, never the stored demo flags.
    var isGoogle = real ? !!(window.Backend && window.Backend.user) : !!(v.google || store.authMethod === "google");
    var phoneState = v.phone ? '<span class="done-badge">' + icon("check") + "Phone verified</span>"
      : '<div class="phone-input"><input class="input cc" value="+1" aria-label="Country code" readonly><input class="input" value="(650) 555-0142" aria-label="Phone number" inputmode="tel"></div>' +
        '<button class="btn btn-ghost btn-sm" style="margin-top:10px" data-act="verify-phone" id="verify-phone">Send code</button>';

    var verifyCard;
    // 2026-10-12 honesty pass: sign-in proves she owns a Google account / phone
    // number, NOT that she is a woman or a mom, so no "verified mom" / "women-only"
    // claims anywhere (the welcome promise, this step, Me, the message policy).
    if (isGoogle) {
      var email = real ? (window.Backend.user.email || store.profile.email || "") : (store.profile.email || "priya.sharma@gmail.com");
      verifyCard = '<div class="card verify-card"><span class="vi" style="background:#fff;border:1px solid #dadce0">' + googleIcon(22) + '</span><div class="grow"><b>Signed in with Google</b><span class="tiny">' + esc(email) + '</span><div class="state"><span class="done-badge">' + icon("check") + "Signed in with Google</span></div></div></div>";
    } else if (real) {
      // 2026-10-14: real mode never shows the demo phone form (fake number, fake
      // code) that dead-ended a beta mom -- Google sign-in only.
      verifyCard = signInErrorCard() +
        '<button class="btn btn-google btn-block" data-act="google-signin" id="verify-google">' + googleIcon(18) + "<span>Continue with Google</span></button>";
    } else {
      verifyCard = '<div class="card verify-card"><span class="vi">' + icon("phone") + '</span><div class="grow"><b>Verify your phone</b><span class="tiny">One account per person, please.</span><div class="state">' + phoneState + "</div></div></div>" +
        (v.phone ? "" : '<div class="auth-divider" style="margin:14px 0 10px"><span>or</span></div>' +
          '<button class="btn btn-google btn-block btn-sm" data-act="google-signin" id="verify-google">' + googleIcon(16) + '<span>Sign in with Google instead</span></button>');
    }

    var canEnter = isGoogle || (!real && v.phone);
    return { tab: null, html:
      '<div class="view">' + obBack("#onboard/about") + '<div class="ob">' + steps(3) +
      "<h1>Almost there</h1>" +
      '<p class="lead">Sign in so your posts stay yours. ' + esc(BRAND.name) + ' is a moderated space for moms — please keep it kind.</p>' +
      verifyCard +
      '<div class="ob-foot"><button class="btn btn-primary btn-block" data-act="finish-onboarding" id="enter-app"' + (canEnter ? "" : " disabled") + ">Enter " + esc(BRAND.name) + "</button>" +
      (isRealMode() ? "" : '<p class="tiny" style="text-align:center;margin-top:10px">Demo: no real data is sent anywhere.</p>') + "</div>" +
      "</div></div>" };
  };

  function homeTop() {
    var sub = hasCity() ? '<div class="sub">' + icon("pin", "").replace('class=""', 'style="width:12px;height:12px"') + esc(store.city) + "</div>" : "";
    return '<header class="topbar"><div class="logo">' + logoMark() + '<div><div class="logo-word">' + esc(BRAND.name) + "</div>" + sub + "</div></div>" +
      '<span style="flex:1"></span>' +
      '<a href="#safety" class="icon-btn" aria-label="Need help now?" style="color:var(--plum)">' + icon("shield") + '</a>' +
      chatsLink() + "</header>";
  }
  // The dot means something new; demo mode always shows it.
  function chatsLink() {
    return '<a class="icon-btn" href="#chats" aria-label="Messages" id="open-chats">' + icon("chat") + '<span class="dot"' + (liveOrLoading() && !chatNews() ? " hidden" : "") + "></span></a>";
  }

  // ------------------------------------------------ Add to Home Screen hint
  // Shown on Home only (never on the welcome screen: one ask at a time), at most
  // once per device: the first time we decide to show it we set INSTALL_KEY, and
  // keep showing it for the rest of that page session until she taps x / Add.
  // Android/desktop Chrome: only when the browser has offered beforeinstallprompt
  // (so the Add button really works). iOS Safari has no prompt API, so a short
  // "Tap Share -> Add to Home Screen" tip instead. Never inside an in-app browser
  // or when already running as the installed app.
  var INSTALL_KEY = "aangan.installHint.v1";
  var installPrompt = null, installHintLive = false;
  function nav() { return typeof navigator !== "undefined" ? navigator : {}; }
  function isStandalone() {
    try {
      if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
    } catch (e) { /* ignore */ }
    return nav().standalone === true;
  }
  function isIOS(ua) { return /iPhone|iPad|iPod/.test(ua || ""); }
  function installHintKind(ua) {
    if (isStandalone()) return null;
    if (installPrompt) return "prompt";
    if (isIOS(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua) && !inAppBrowser(ua)) return "ios";
    return null;
  }
  function installHint() {
    if (!store.onboarded || (isRealMode() && !window.Backend.user)) return "";
    var kind = installHintKind(nav().userAgent || "");
    if (!kind) return "";
    if (!installHintLive) {
      var seen = null;
      try { seen = localStorage.getItem(INSTALL_KEY); } catch (e) { /* ignore */ }
      if (seen) return "";
      try { localStorage.setItem(INSTALL_KEY, "1"); } catch (e) { /* ignore */ }
      installHintLive = true;
    }
    var body = kind === "prompt"
      ? "<b>Add " + esc(BRAND.name) + " to your home screen</b><span>Opens like an app, one tap away.</span>"
      : "<b>Add " + esc(BRAND.name) + " to your home screen</b><span>Tap Share → Add to Home Screen.</span>";
    return '<div class="card install-hint" id="install-hint"><span class="ih-i" aria-hidden="true">📲</span><div class="grow">' + body + "</div>" +
      (kind === "prompt" ? '<button class="btn btn-primary btn-sm" data-act="install-app" id="install-app">Add</button>' : "") +
      '<button class="icon-btn" data-act="install-dismiss" id="install-dismiss" aria-label="Dismiss">✕</button></div>';
  }

  // Post types (2026-10-31): intent "advice" = Question (untyped posts count as
  // Questions too), "vent" = Vent, "experience" = Experience. Experience posts
  // are the "Moms' tips" feed (#tips); like every post, signed-in moms only.
  var homeSeg = "all", homeType = "all";
  function postType(p) { return p.intent === "vent" || p.intent === "experience" ? p.intent : "question"; }
  V.tips = function () { homeSeg = "tips"; return V.home(); };
  V.home = function () {
    var circles = D.circles.map(function (c) {
      return '<a class="card circle-card" href="#circle/' + c.id + '" style="text-decoration:none;color:inherit"><span class="ce">' + c.emoji + "</span><b>" + esc(c.name) + "</b><span>" + circleCount(c) + "</span></a>";
    }).join("");
    var isLoading = window.Backend && liveOrLoading() && !feedNow();
    var all = allPosts();
    var savedCount = Object.keys(store.saved || {}).filter(function (k) { return store.saved[k]; }).length;
    var feedPosts = homeSeg === "saved" ? all.filter(function (p) { return isSaved(p.id); })
      : homeSeg === "tips" ? all.filter(function (p) { return p.intent === "experience"; })
      : all.filter(function (p) { return homeType === "all" || postType(p) === homeType; });
    var feed = feedPosts.map(function (p) { return postCard(p); }).join("");
    var feedHtml = isLoading
      ? '<div style="text-align:center;padding:40px 20px;color:var(--text-muted)">Loading posts...</div>'
      : (feed || (homeSeg === "saved"
          ? emptyState("⭐", "No saved posts yet", "Tap the bookmark icon on any post to save it here for later.")
          : homeSeg === "tips" ? emptyState("🌱", "No tips yet", "Been through something? Share what worked for you as an Experience post.")
          : '<div style="text-align:center;padding:40px 20px;color:var(--text-muted)">Be the first to share. You\'re not alone.</div>'));
    var countStr = isLoading ? "..." : feedPosts.length + " posts";
    var segs = '<div class="seg" role="tablist" style="margin:10px 18px 0;max-width:100%;"><button data-act="home-seg" data-v="all" aria-pressed="' + (homeSeg === "all") + '">Fresh today</button><button data-act="home-seg" data-v="tips" aria-pressed="' + (homeSeg === "tips") + '">🌱 Moms\' tips</button><button data-act="home-seg" data-v="saved" aria-pressed="' + (homeSeg === "saved") + '">⭐ Saved (' + savedCount + ')</button></div>' +
      (homeSeg === "all" ? '<div class="chips" id="type-filter" style="margin:10px 18px 0">' + [["all", "All"], ["question", "❓ Questions"], ["vent", "🫂 Vents"]].map(function (t) {
        return '<button class="chip" data-act="home-type" data-v="' + t[0] + '" aria-pressed="' + (homeType === t[0]) + '">' + t[1] + "</button>";
      }).join("") + "</div>" : "");
    return { tab: "home", html:
      '<div class="view">' + homeTop() +
      '<div class="hello"><h2>' + greeting() + ", " + esc(store.profile.nickname) + ' <span aria-hidden="true">🌼</span></h2><p>Here\'s what moms near you are talking about.</p></div>' + installHint() +
      '<div class="section" style="padding:0;margin-top:14px"><div class="section-head" style="padding:0 18px"><h2>Your circles</h2><span class="muted">Swipe →</span></div>' +
      '<div class="circles-row">' + circles + "</div></div>" +
      '<div class="kind-banner"><span class="kb-i">💛</span><div><b>A kind space, always</b><span>Supportive reactions only — no downvotes, no shaming.</span></div></div>' +
      segs +
      '<div class="section-head" style="padding:0 18px;margin-top:10px;"><h2>' + (homeSeg === "saved" ? "Saved posts" : homeSeg === "tips" ? "Moms' tips" : "Fresh today") + '</h2><span class="muted">' + countStr + '</span></div>' +
      '<div class="feed">' + feedHtml + "</div></div>" };
  };

  V.circle = function (id) {
    var c = circle(id);
    if (!c) return V.home();
    var posts = allPosts().filter(function (p) { return p.circle === id; });
    var joined = store.joined[id] !== false;
    return { tab: "home", html:
      '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title">Circle</span></div>' +
      '<div class="card circle-hero"><span class="ce">' + c.emoji + '</span><div style="flex:1"><h2>' + esc(c.name) + '</h2><p class="tiny">' + esc(c.desc) + (isRealMode() ? "" : " · " + circleCount(c)) + '</p></div>' +
      '<button class="btn btn-sm ' + (joined ? "btn-ghost" : "btn-primary") + '" data-act="join" data-id="' + id + '">' + (joined ? "Joined ✓" : "Join") + "</button></div>" +
      '<div style="padding:0 14px 14px"><a class="btn btn-warm btn-block" href="#ask/' + id + '" style="text-decoration:none">' + icon("plus") + "Ask in this circle</a></div>" +
      '<div class="feed">' + (posts.length ? posts.map(function (p) { return postCard(p); }).join("") : emptyState("🌱", "Be the first to post here", "Your question could help another mom feel less alone.")) + "</div></div>" };
  };

  function freshAsk() { return { circle: null, title: "", body: "", anon: null, nudge: null, intent: null, photo: null, id: null, sig: null }; }
  // Unsent words stay on this phone, inside her own store, until sent or signed out.
  // They are never sent by themselves. sig is the draft as she last tried to send it and id
  // that try's id: the same draft goes again under the same id, which the rules accept only
  // once; anything changed (named or anonymous included) goes under a new one (sendTry).
  var askDraft = Object.assign(freshAsk(), store.drafts && store.drafts.ask), draftSig = JSON.stringify(store.drafts || {}), meetDraft = {};
  function keepDrafts() {
    var a = askDraft, r = replyDraft, d = {}, replies = Object.assign({}, store.drafts && store.drafts.replies);
    if (a.title.trim() || a.body.trim() || a.photo) d.ask = { circle: a.circle, title: a.title, body: a.body, anon: a.anon, intent: a.intent, photo: a.photo, id: a.id, sig: a.sig };
    else a.id = a.sig = null;  // wiped clean: what she types next is a new post
    if (r.pid && r.text.trim()) replies[r.pid] = { text: r.text, anon: r.anon, id: r.id, sig: r.sig }; else { r.id = r.sig = null; delete replies[r.pid]; }
    if (Object.keys(replies).length) d.replies = replies;
    var sig = JSON.stringify(d);
    if (sig === draftSig) return;
    store.drafts = d; draftSig = save() ? sig : null;
  }
  // pid: the post a reply is under; null for a new post.
  function draftOf(pid) { return !pid ? askDraft : replyDraft.pid === pid ? replyDraft : ((store.drafts && store.drafts.replies) || {})[pid]; }
  function clearDraft(pid) {
    if (!pid) askDraft = freshAsk();
    else if (replyDraft.pid === pid) { replyDraft.text = ""; replyDraft.nudge = null; }
    else if (store.drafts && store.drafts.replies) delete store.drafts.replies[pid];
    draftSig = null; keepDrafts();
  }
  function wordsOf(d) { return { circle: d.circle, title: (d.title || "").trim(), body: (d.body || d.text || "").trim(), anon: !!d.anon, intent: d.intent, photo: d.photo }; }
  function hash(t) {
    for (var h = 0, i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return t.length + ":" + h;
  }
  function sigOf(d) { return hash(JSON.stringify(wordsOf(d))); }
  function onForm(pid) { var r = parseHash(); return pid ? r.name === "q" && r.arg === pid : r.name === "ask"; }

  // Every try to send leaves a note on this phone: {id, pid, anon, who, at, ok}, never the
  // words, and her account only as a hash. Its answer can get lost, and Firestore can still land it after we gave up. So
  // until ok (she knows it is up) the server is asked for that id on launch, on return, on
  // reconnect and before she sends again. Kept apart from her store: a named one outlives a
  // sign-out. An anonymous one never does, or the next person on this phone could tell whose
  // post it is (dropDrafts, claimStore). None is kept past a week, except a named one the
  // server hasn't been asked about yet (checkTries): she must still hear that it is up.
  // Nothing is ever deleted by itself: she is told (wentOut) and chooses.
  var TRY_KEY = "momsakhi.tries.v1", triesRam = null, SEND_MAX = 30000;
  var sending = {};  // the post, or the reply by its post's id, being sent now: that form is locked
  var wentOut = [];  // tries that are up but are not what her draft says: {id, pid, anon, what}
  function tries() { try { return triesRam || JSON.parse(localStorage.getItem(TRY_KEY)) || []; } catch (e) { return []; } }
  function noteTry(t, change) {
    t = Object.assign({}, t, change);
    keepTries(tries().filter(function (x) { return x.id !== t.id && !(x.ok && x.at < Date.now() - 7 * 864e5); }).concat(t));
  }
  function keepTries(list) {
    try { localStorage.setItem(TRY_KEY, JSON.stringify(list)); triesRam = null; } catch (e) { triesRam = list; }
  }
  keepTries(tries().filter(function (t) { return t.at > Date.now() - 7 * 864e5 || (!t.anon && !t.ok); }));
  // Hers, not known to be up, and not being sent right now. pid: only that form's.
  function openTries(pid) {
    var u = window.Backend && window.Backend.user;
    return tries().filter(function (t) { return u && t.who === hash(u.uid) && !t.ok && (pid === undefined || t.pid === pid) && (sending[t.pid || "ask"] || {}).id !== t.id; });
  }
  function checkTries(pid) {
    var B = window.Backend, u = B && B.user;
    return Promise.all((isRealMode() ? openTries(pid) : []).map(function (t) {
      return B.sentCopy(t.pid, t.id).then(function (copy) {
        if (B.user !== u) return;
        if (copy) { landed(t.id, copy); return; }
        showOut(t.id, null);
        if (t.at < Date.now() - 7 * 864e5) noteTry(t, { ok: true });  // it will never arrive now
      });
    }));
  }
  function lookForTries() { checkTries().catch(function (e) { console.warn("MomSakhi: couldn't check an earlier try yet", e); }); }
  function lookIfSeen(items) {
    if (openTries().some(function (t) { return !wentOut.some(function (o) { return o.id === t.id; }) && items.some(function (x) { return x.id === t.id; }); })) lookForTries();
  }
  function landed(id, copy) {
    var t = openTries().filter(function (x) { return x.id === id; })[0], d = t && draftOf(t.pid);
    if (!t) return;
    if (copy.anon) { store.myAnon = store.myAnon || {}; store.myAnon[t.pid ? t.pid + "_" + id : id] = true; save(); }
    // Just what her draft says: that is it, sent. (Unless the same words are on their way again.)
    if (d && !wentOut.some(function (o) { return o.id === id; }) && !(sending[t.pid || "ask"] || {}).id && window.Backend.sameWords(copy, wordsOf(d))) {
      noteTry(t, { ok: true }); clearDraft(t.pid);
      if (onForm(t.pid)) rerender(); else rerenderIdle();
      toast("Your last " + (t.pid ? "reply" : "post") + " did go out 💛");
      return;
    }
    showOut(id, { id: id, pid: t.pid, anon: !!copy.anon, what: String(copy.title || copy.body || "") });
  }
  function showOut(id, o) {
    var old = wentOut.filter(function (x) { return x.id === id; })[0];
    if (old && o) return;
    wentOut = wentOut.filter(function (x) { return x.id !== id; }).concat(o || []);
    drawOut();
  }
  // At the top of every screen, until she chooses.
  function drawOut() {
    var old = $("#went-out"), o = window.Backend && window.Backend.user && wentOut[0], d = o && draftOf(o.pid);
    if (old) old.outerHTML = "";
    if (!o) return;
    var kind = o.pid ? "reply" : "post", what = o.what.length > 60 ? o.what.slice(0, 60) + "…" : o.what;
    $("#screen").insertAdjacentHTML("afterbegin", '<div class="card went-out" id="went-out" role="alert"><b>An earlier try of your ' + kind + " went out " + (o.anon ? "anonymously" : "with your name on it") + "</b>" +
      (what ? "<p>“" + esc(what) + "”</p>" : "") +
      (o.failed ? '<p class="went-out-failed">We couldn\'t delete it. It is still up. Please try again when you have signal.</p>' : "<p>It is up now and other moms can see it.</p>") +
      (d && wordsOf(d).title + wordsOf(d).body ? "<p>What you have written since is still here, not sent.</p>" : "") +
      '<div class="went-out-acts"><button class="btn btn-ghost btn-sm" data-act="out-delete" data-id="' + o.id + '"' + (o.busy ? " disabled" : "") + ">" + (o.busy ? "Deleting…" : "Delete it") + "</button>" +
      '<button class="btn btn-primary btn-sm" data-act="out-keep" data-id="' + o.id + '"' + (o.busy ? " disabled" : "") + ">Keep it</button></div></div>");
  }
  // She deleted it herself. Its id is never used again, and a try still on its way could put
  // it back, so it is looked for again.
  function deletedByHand(id) {
    var kept = (store.drafts && store.drafts.replies) || {};
    tries().forEach(function (t) { if (t.id === id) noteTry(t, { ok: false, at: Date.now() }); });
    [askDraft, replyDraft].concat(Object.keys(kept).map(function (p) { return kept[p]; })).forEach(function (d) { if (d.id === id) d.id = null; });
    draftSig = null; keepDrafts();
    showOut(id, null);
  }
  function inTime(p) {
    var timer;
    return Promise.race([p, new Promise(function (res, no) { timer = setTimeout(function () { no({ code: "deadline-exceeded" }); }, SEND_MAX); })])
      .finally(function () { clearTimeout(timer); });
  }
  // Sends her draft once, with its form locked until it is sent, fails or runs out of time.
  // An earlier try whose outcome is unknown is looked up first. send(id) does the sending;
  // done(id) follows only when the server has it.
  function sendTry(pid, what, send, done) {
    var B = window.Backend, u = B.user, slot = pid || "ask", me = {}, sig = sigOf(draftOf(pid));
    function mine() { return sending[slot] === me && B.user === u; }
    function unlock() { var m = mine(); note(); if (sending[slot] === me) delete sending[slot]; return m; }
    if (sending[slot]) return;
    sending[slot] = me;
    var note = slowNote(), work = checkTries(pid).then(function () {
      var d = draftOf(pid);
      if (!mine()) throw { code: "deadline-exceeded" };
      if (wentOut.some(function (o) { return o.pid === pid; })) { toast("Not sent yet. First choose what to do with your earlier try."); return null; }
      if (!d || sigOf(d) !== sig) return null;  // the earlier try was this one, and is up
      if (d.sig !== sig || !d.id) d.id = B.newId();
      d.sig = sig; me.id = d.id;
      noteTry({ id: d.id, pid: pid, anon: !!d.anon, who: hash(u.uid), at: Date.now() });
      draftSig = null; keepDrafts();
      return send(d.id).then(function () { return d.id; });
    });
    rerender();
    inTime(work).then(function (id) {
      if (!unlock()) return;
      var d = draftOf(pid);
      if (!id || !d || d.id !== id) { if (onForm(pid)) rerender(); lookForTries(); return; }  // not sent, or she deleted it meanwhile
      tries().forEach(function (t) { if (t.id === id) noteTry(t, { ok: true }); });
      clearDraft(pid); done(id);
    }).catch(function (e) {
      if (!unlock()) return;
      if (onForm(pid)) rerender();
      lookForTries(); work.then(lookForTries, function () {});  // it may still land
      if (!/unavailable|deadline|offline/.test(errCode(e))) { failToast(what, null)(e); return; }
      console.warn("MomSakhi: not sent", e);
      toast(draftSig === null ? "Not sent. Keep the app open and tap again when you have signal." : "Not sent. Your words are saved on this phone. Tap again when you have signal.");
    });
  }
  V.ask = function (circleId) {
    var lock = !!sending.ask;
    if (!lock && circleId && circle(circleId)) askDraft.circle = circleId;
    if (askDraft.anon === null) askDraft.anon = store.profile.anonByDefault;
    var picks = D.circles.map(function (c) {
      return '<button class="chip" data-act="ask-circle" data-id="' + c.id + '" aria-pressed="' + (askDraft.circle === c.id) + '">' + c.emoji + " " + esc(c.name) + "</button>";
    }).join("");
    var canPost = askDraft.title.trim().length > 4;
    return { tab: "ask", html:
      '<div class="view"><header class="topbar"><h1>Ask your circle</h1><button class="icon-btn" data-act="go" data-to="#home" aria-label="Close">' + icon("close") + "</button></header>" +
      '<fieldset class="compose"' + (lock ? " disabled" : "") + ">" +
      '<div class="field"><span class="label">Circle <span class="tiny">(optional)</span></span><div class="circle-pick">' + picks + "</div></div>" +
      '<div class="field"><label for="ask-title">Your question</label><input class="input" id="ask-title" data-input="ask-title" maxlength="140" placeholder="e.g. How did you handle the first week of daycare?" value="' + esc(askDraft.title) + '"></div>' +
      '<div class="field"><label for="ask-body">Add details <span class="tiny">(optional)</span></label><textarea class="input" id="ask-body" data-input="ask-body" maxlength="1200" placeholder="Share as much or as little as you like. This is a safe space.">' + esc(askDraft.body) + "</textarea>" +
      '<div style="margin-top:8px;display:flex;align-items:center;gap:10px;">' +
      '<button type="button" class="btn btn-ghost btn-sm" data-act="ask-add-photo" id="ask-photo-btn" style="display:inline-flex;align-items:center;gap:6px;">' + icon("camera") + ' Add photo</button>' +
      '<input type="file" id="ask-photo-input" accept="image/*" style="display:none">' +
      '</div>' +
      (askDraft.photo ? '<div class="photo-preview" style="position:relative;display:inline-block;margin-top:10px;border-radius:10px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.12);"><img src="' + askDraft.photo + '" alt="Upload preview" style="max-height:160px;max-width:100%;display:block;border-radius:10px;"><button type="button" class="icon-btn remove-photo-btn" data-act="ask-remove-photo" aria-label="Remove photo" style="position:absolute;top:6px;right:6px;background:rgba(0,0,0,0.65);color:#fff;width:28px;height:28px;border-radius:50%;padding:4px;border:none;cursor:pointer;">' + icon("close") + '</button></div>' : '') +
      '<p class="demo-link">✨ <button class="link" data-act="ask-demo" id="kindness-demo">See the kindness check in action</button></p></div>' +
      '<div style="margin-top:12px;margin-bottom:12px"><label style="font-weight:600;font-size:14px;color:var(--ink)">What kind of post? <span class="tiny muted" style="font-weight:normal">(optional)</span></label><div class="chips" style="margin-top:8px">' +
      '<button class="chip" data-act="ask-intent" data-val="advice" aria-pressed="' + (askDraft.intent === 'advice') + '">❓ Question</button>' +
      '<button class="chip" data-act="ask-intent" data-val="vent" aria-pressed="' + (askDraft.intent === 'vent') + '">🫂 Vent</button>' +
      '<button class="chip" data-act="ask-intent" data-val="experience" aria-pressed="' + (askDraft.intent === 'experience') + '">🌱 Experience</button></div>' +
      (askDraft.intent === "experience" ? '<p class="tiny" style="margin-top:6px">Share what worked for you. It also shows in Moms\' tips, and moms can share a link to it.</p>' : "") + "</div>" +
      '<div class="card toggle-row" style="margin-top:16px"><div class="grow"><b>Post anonymously</b><span>' + (askDraft.anon ? 'Hidden from other moms. ' + esc(BRAND.name) + '\'s moderators can see who posted, for safety.' : "Shown as " + esc(store.profile.nickname)) + "</span></div>" + switchEl(askDraft.anon, "ask-anon", "Post anonymously") + "</div>" +
      '<div class="anon-preview">' + avatar(askDraft.anon ? null : store.profile.nickname, D.me.hue, "sm") + "<span>Posting as <b>" + (askDraft.anon ? "Anonymous mom" : esc(store.profile.nickname)) + "</b></span></div>" +
      '<div id="ask-nudge-slot">' + (askDraft.nudge ? nudgeHtml(askDraft.body || askDraft.title, askDraft.nudge, "ask") : "") + "</div>" +
      '<div style="margin-top:18px"><button class="btn btn-primary btn-block" data-act="ask-post" id="ask-post"' + (canPost ? "" : " disabled") + ">" + (lock ? "Sending…" : askDraft.intent === "experience" ? "Share experience" : askDraft.intent === "vent" ? "Post" : "Post question") + "</button>" +
      (lock ? '<p class="tiny" style="text-align:center;margin-top:6px">You can change it again if it doesn\'t go out.</p>' : "") +
      '<p class="tiny ask-hint" id="ask-hint" style="text-align:center;margin-top:6px;' + (canPost ? "display:none;" : "") + '">Add a title (at least 5 characters) to post</p></div>' +
      '<p class="tiny" style="text-align:center;margin-top:10px;font-weight:600">Moms supporting moms — not a replacement for your doctor or therapist.</p>' +
      '<p class="tiny" style="text-align:center;margin-top:4px">Be kind. Every mom here is doing her best. 💛</p>' +
      "</fieldset></div>" };
  };

  var replyDraft = { pid: null, text: "", anon: null, nudge: null };
  // Signed-out mom on a shared post link. Posts are members-only in
  // firestore.rules (allow read: if isMember()), so show a teaser, not the post.
  V.qteaser = function () {
    return { tab: null, html:
      '<div class="welcome view" id="q-teaser">' +
      '<div class="toran" aria-hidden="true"></div>' + mandala() +
      '<div class="welcome-hero">' +
      '<div class="logo">' + logoMark() + '<span class="logo-word" style="font-size:28px">' + esc(BRAND.name) + "</span></div>" +
      '<div class="card" style="padding:20px;margin:16px 0;text-align:left">' +
      '<h2 style="margin:0 0 8px">A mom asked a question here \ud83d\udcac</h2>' +
      "<p style=\"margin:0\">Moms in the circle are sharing what helped them. Sign in to read her question and add your reply \u2014 we\u2019ll bring you right back to it.</p></div></div>" +
      '<div class="welcome-cta">' + signInErrorCard() + inAppCard() +
      '<button class="btn btn-google btn-block" data-act="google-signin" id="google-signin" style="font-size:17px;padding:16px">' + googleIcon(20) + "<span>Sign in with Google to read &amp; reply</span></button>" +
      '<p class="tiny" style="margin-top:10px">Free \u00b7 for moms \u00b7 kind and moderated. ' +
      '<a href="#welcome" id="q-teaser-more">What is ' + esc(BRAND.name) + "?</a></p>" +
      '<p class="tiny terms-line">By continuing you agree to our <a href="#privacy">Terms &amp; Privacy</a>.</p>' +
      "</div></div>" };
  };
  V.q = function (id) {
    var p = post(id);
    if (!p && liveOrLoading() && !(opened && opened.id === id && opened.done)) {
      return { tab: null, html: '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") +
        '</button><span class="title">Community</span></div><div style="text-align:center;padding:40px 20px;color:var(--text-muted)">Opening post...</div></div>' };
    }
    if (!p) return V.home();
    if (replyDraft.pid !== id) replyDraft = Object.assign({ pid: id, text: "", anon: false, nudge: null, id: null, sig: null }, ((store.drafts && store.drafts.replies) || {})[id]);
    var c = p.circle ? circle(p.circle) : null;
    var ans = answersFor(p).slice().sort(function (a, b) { return (b.expert ? 1 : 0) - (a.expert ? 1 : 0); });
    var list = ans.map(function (a) {
      var name = a.anon ? "Anonymous mom" : a.author;
      var timeStr = esc(a.time) + (a.editedAt ? " <span style='opacity:0.8'>(edited)</span>" : "");
      return '<article class="card answer ' + (a.expert ? "expert" : "") + '" id="answer-' + a.id + '">' +
        '<div class="post-head">' + avatar(a.anon ? null : a.author, a.hue) + '<div class="who"><b>' + esc(name) +
        (a.expert ? ' <span class="expert-badge">' + icon("check") + esc(a.expert.label) + "</span>" : "") + "</b><span>" +
        (a.expert ? esc(a.expert.role) + " · " : "") + timeStr + "</span></div>" +
        '<button class="icon-btn" style="width:34px;height:34px;box-shadow:none;background:transparent" data-act="answer-menu" data-pid="' + p.id + '" data-id="' + a.id + '" data-author="' + esc(a.author || "") + '" aria-label="More options">' + icon("more") + "</button></div>" +
        '<p class="body">' + esc(a.body) + '</p><div class="post-foot">' + reactionBar(p.id + "/" + a.id, a.reactions || {}) + "</div></article>";
    }).join("");
    return { tab: null, after: function () { var t = $("#reply-text"); if (t && t.value) { t.style.height = "auto"; t.style.height = Math.min(120, t.scrollHeight) + "px"; } }, html:
      '<div class="view" style="padding-bottom:0"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title">' + (c ? (c.emoji + " " + esc(c.name)) : "Community") + "</span></div>" +
      '<div class="q-detail">' + postCard(p, { full: true }) + "</div>" +
      (p.intent === "vent" ? '<div style="background:var(--marigold-soft);padding:12px 18px;text-align:center;font-size:14px;color:#7A4F0C;font-weight:500;margin-bottom:8px">\ud83e\udec2 She\'s here to vent \u2014 offer support, not fixes \ud83d\udc9c</div>' : "") +
      '<div class="answers-head"><h2>' + ans.length + " supportive " + (ans.length === 1 ? "reply" : "replies") + '</h2><span class="tiny">Kindest first</span></div>' +
      '<div class="answers">' + (list || emptyState("🤍", "No replies yet", "Share what worked for you — even a hug helps.")) + "</div>" +
      '<div style="height:16px"></div>' +
      '<fieldset class="reply-box"' + (sending[id] ? " disabled" : "") + '><div id="reply-nudge-slot">' + (replyDraft.nudge ? nudgeHtml(replyDraft.text, replyDraft.nudge, "reply") : "") + "</div>" +
      '<div class="reply-anon">' + switchEl(replyDraft.anon, "reply-anon", "Reply anonymously") + (sending[id] ? "Sending " : "Reply ") + (replyDraft.anon ? "anonymously" : "as " + esc(store.profile.nickname)) +
      '<span style="flex:1"></span><button class="link" style="font-size:12px" data-act="reply-demo" id="reply-kindness-demo">Try kindness check</button></div>' +
      '<div class="reply-inner"><textarea id="reply-text" data-input="reply-text" rows="1" placeholder="Write a kind reply…" aria-label="Write a reply">' + esc(replyDraft.text) + "</textarea>" +
      '<button class="send-btn" data-act="reply-send" aria-label="Send reply" id="reply-send">' + icon("send") + "</button></div></fieldset>" +
      '<p class="tiny" style="text-align:center;margin-top:10px;font-weight:600">Moms supporting moms — not a replacement for your doctor or therapist.</p></div>' };
  };

  // DEMO MODE ONLY. The neighbourhood dots are fictional demo data, so the map is
  // drawn as a generic sample (no real place names) and captioned as such; real
  // mode never shows it (V.nearby renders an honest empty state instead).
  function mapSvg(activeHood) {
    var s = '<svg viewBox="0 0 340 220" role="img" aria-label="Sample neighbourhood map (demo data)">' +
      '<rect width="340" height="220" fill="#F7EEDF"/>' +
      '<path d="M0 0H340V26C290 40 236 22 176 36 112 50 64 30 0 44Z" fill="#D5E8E4"/>' +
      '<path d="M54 40c18-6 44-6 58 4 4 10-6 18-26 18-20 0-36-8-32-22z" fill="#D9E8CF"/>' +
      '<path d="M0 72C90 62 200 74 340 62" stroke="#EBCB9C" stroke-width="7" fill="none"/>' +
      '<path d="M0 134C100 128 220 122 340 116" stroke="#EADBC5" stroke-width="5" fill="none"/>' +
      '<path d="M112 44C118 100 102 160 120 220" stroke="#A9CFC9" stroke-width="2.5" fill="none" stroke-dasharray="1 0"/>' +
      '<path d="M162 66V220" stroke="#E6D6C2" stroke-width="1.5" stroke-dasharray="4 4" fill="none"/>' +
      '<text x="18" y="210" font-size="8.5" font-weight="700" fill="#8F7E74" letter-spacing="2" font-family="Plus Jakarta Sans">SAMPLE MAP · DEMO</text>';
    D.neighbourhoods.forEach(function (h) {
      var on = activeHood === h.id;
      s += '<g class="hood ' + (on ? "active" : "") + '" data-act="hood" data-id="' + h.id + '" tabindex="0" role="button" aria-label="' + esc(h.name) + ", about " + h.moms + ' moms">' +
        '<circle class="halo" cx="' + h.x + '" cy="' + h.y + '" r="' + (on ? 24 : 19) + '" fill="rgba(232,163,61,.22)"/>' +
        '<circle cx="' + h.x + '" cy="' + h.y + '" r="11" fill="' + (on ? "#1E4D4F" : "#B9572F") + '"/>' +
        '<text x="' + h.x + '" y="' + (h.y + 3.5) + '" font-size="9" font-weight="700" fill="#fff" text-anchor="middle" font-family="Plus Jakarta Sans">' + h.moms + "</text>" +
        '<text x="' + h.x + '" y="' + (h.y + 22) + '" font-size="7" font-weight="600" fill="#5E4A40" text-anchor="middle" font-family="Plus Jakarta Sans">' + esc(h.short) + "</text></g>";
    });
    return s + "</svg>";
  }

  // "Meetup feature" = everything that needs to know where she is: the Meetups tab
  // (list, RSVP, host) and Nearby moms (map, say-hi). Both show this card until a
  // city is set; feed, posting, replies, circles, chats and Me never need one.
  function cityGate(tab, title) {
    return { tab: tab, html:
      '<div class="view"><header class="topbar"><h1>' + title + "</h1></header>" +
      '<div class="card city-gate" id="city-gate"><span class="cg-i" aria-hidden="true">📍</span>' +
      "<h2>Add your city to use meetups</h2>" +
      '<p class="muted">Meetups and Nearby moms are local, so we need your city first. It\'s only used to show moms and meetups near you — the rest of ' + esc(BRAND.name) + " works without it.</p>" +
      cityField("gate-city", "Your city") +
      '<button class="btn btn-primary btn-block" data-act="save-city" data-src="gate-city" id="gate-save">Save</button></div></div>' };
  }

  // ---- Nearby, real mode: city only. near.mine mirrors HER /nearby/{uid} doc on the
  // server (undefined = not known yet, null = not opted in), so the switch never
  // shows a state the server doesn't have. Not in `store`: nothing about it may
  // outlive her session on this device.
  function freshNear() { return { mine: undefined, moms: null, key: null, error: false, busy: false }; }
  var near = freshNear();
  // Moms in one city match when this is equal. Ignores capitals, extra spaces, dots
  // and spacing round commas; spells the country one way; drops "India" (a bare city
  // means India, see CITY_HINT) and "USA" when a state is there too. It never drops
  // or guesses a state or any other country: "Birmingham" is not "Birmingham, UK".
  var COUNTRY_KEYS = { "us": "usa", "united states": "usa", "united states of america": "usa", "united kingdom": "uk", "united arab emirates": "uae" };
  function cityKey(v) {
    var s = cleanCity(v).toLowerCase();
    var parts = s.replace(/\./g, "").split(",").map(function (x) { return x.replace(/\s+/g, " ").trim(); }).filter(Boolean);
    var n = parts.length - 1;
    if (n > 0) {
      parts[n] = COUNTRY_KEYS[parts[n]] || parts[n];
      if (parts[n] === "india" || (parts[n] === "usa" && n > 1)) parts.pop();
    }
    return parts.join(",") || s;
  }
  function nearbyEntry() {
    return hasCity() ? { nickname: cleanNick(store.profile.nickname) || "Mom", city: store.city, cityKey: cityKey(store.city) } : null;
  }
  function nearbyChanged() { if (parseHash().name === "nearby") rerender(); }
  function stopNearbyList() { var B = window.Backend; if (B._unsubNearList) B._unsubNearList(); B._unsubNearList = null; near.key = null; }
  function nearbyFailed(e) { console.error("MomSakhi: nearby listener failed", e); near.error = true; nearbyChanged(); }
  // Her entry changed on the server: follow it with the list for that city.
  function setNearMine(mine) {
    var B = window.Backend, key = mine ? mine.cityKey : null;
    var same = near.mine !== undefined && !near.error && JSON.stringify(near.mine) === JSON.stringify(mine);
    near.mine = mine;
    if (key !== near.key) {
      stopNearbyList();
      near.error = false; near.key = key;
      if (key) B._unsubNearList = B.listenNearby(key, function (moms) {
        near.moms = { key: key, list: moms }; near.error = false; nearbyChanged();
      }, nearbyFailed);
    }
    if (!same) nearbyChanged();
  }
  // Every auth change starts from nothing, so one mom's state never shows for the
  // next one. keep = same mom, just fresh listeners.
  function syncNearby(keep) {
    var B = window.Backend;
    if (B._unsubNear) { B._unsubNear(); B._unsubNear = null; }
    stopNearbyList();
    if (!keep) near = freshNear();
    syncChats(keep);
    near.error = false;
    if (!B.user || !B.listenMyNearby || !hasAccess()) return;
    B._unsubNear = B.listenMyNearby(B.user.uid, setNearMine, nearbyFailed);
  }
  // Signing out also takes her out of Nearby: she couldn't turn it off while signed
  // out. Resolves false if that didn't reach the server (never blocks signing out).
  function leaveNearby() {
    var B = window.Backend;
    if (!B.user || !B.setNearby || near.mine === null) return Promise.resolve(true);
    return Promise.race([
      B.setNearby(B.user.uid, null).then(function () { return true; }),
      new Promise(function (res) { setTimeout(function () { res(false); }, 5000); })
    ]).catch(function (e) { console.error("MomSakhi: couldn't leave Nearby", e); return false; });
  }
  function nearbyLive() {
    var mine = near.mine;
    var retry = emptyState("🌿", "Couldn't load Nearby", "Check your connection and try again.") +
      '<button class="btn btn-ghost btn-sm" data-act="nearby-retry" id="nearby-retry" style="justify-self:center">Try again</button>';
    var head = '<div class="view"><header class="topbar"><h1>Moms nearby</h1>' + chatsLink() + "</header>" + cityStrip(mine ? mine.city : "");
    function toggle(title, sub) {
      return '<div class="card toggle-row"><div class="grow"><b>' + title + "</b><span>" + sub + "</span></div>" +
        switchEl(!!mine, "nearby-live", "Show me in Nearby", ' id="nearby-toggle"' + (near.busy ? " disabled" : "")) + "</div>";
    }
    if (mine === undefined) {
      return { tab: "nearby", html: head + '<div class="mom-list">' + (near.error ? retry : '<p class="tiny" style="text-align:center">Checking…</p>') + "</div></div>" };
    }
    if (!mine) {
      return { tab: "nearby", html: head + '<div class="optin" id="nearby-optin" style="min-height:0">' +
        '<p class="lead">See other moms in your city, and let them see you. You\'re hidden until you turn this on.</p>' +
        '<div class="optin-list">' +
        '<div class="row"><span class="oi">' + icon("user") + "</span><div><b>What they see</b>Your nickname and city only: \"" + esc(cleanNick(store.profile.nickname) || "Mom") + " · " + esc(store.city) + '"</div></div>' +
        '<div class="row"><span class="oi">' + icon("pin") + "</span><div><b>Never your exact location</b>We don't ask your phone where you are.</div></div>" +
        '<div class="row"><span class="oi">' + icon("eyeoff") + "</span><div><b>Off anytime</b>Turning it off deletes your entry.</div></div></div>" +
        toggle("Show me in Nearby", "Off by default") + "</div></div>" };
    }
    var uid = window.Backend.user && window.Backend.user.uid;
    var moms = near.moms && near.moms.key === mine.cityKey ? near.moms.list.filter(function (m) {
      return m.id !== uid && !isBlocked(m.nickname, m.id);
    }).sort(function (a, b) { return String(a.nickname).localeCompare(String(b.nickname)); }) : null;
    var body = near.error ? retry : !moms ? '<p class="tiny" style="text-align:center">Loading…</p>'
      : moms.map(function (m) {
        return '<article class="card mom"><div class="mom-top">' + avatar(m.nickname, "teal", "lg") + '<div class="grow"><b>' + esc(m.nickname) +
          '</b><span class="loc">' + icon("pin") + "<span>" + esc(m.city) + "</span></span></div></div>" + hiActions(m.id) + "</article>";
      }).join("") || emptyState("🌿", "No other moms in " + esc(mine.city) + " yet",
        "When another mom here turns this on, you'll see her. Moms match when they write the city the same way, so check how yours is written.");
    return { tab: "nearby", html: head + '<div class="mom-list" id="nearby-list">' +
      toggle("You're shown in Nearby", 'As "' + esc(mine.nickname) + " · " + esc(mine.city) + '". Turn off to delete your entry.') + body +
      '<p class="tiny" style="text-align:center">Private chat opens when you both say hi.</p></div></div>' };
  }

  var nearbyFilter = null;
  V.nearby = function () {
    // Already visible? Then always show the way to turn it off, city or not.
    if (isRealMode() && (near.mine || hasCity())) return nearbyLive();
    if (!hasCity()) return cityGate("nearby", "Moms nearby");
    if (!store.nearbyOn) {
      return { tab: "nearby", html:
        '<div class="view"><div class="optin">' +
        '<svg class="optin-art" viewBox="0 0 220 170" aria-hidden="true"><circle cx="110" cy="88" r="78" fill="#FDE9DA"/><circle cx="110" cy="88" r="52" fill="#FCEFD3"/>' +
        '<circle cx="110" cy="88" r="26" fill="#E0EEEB"/><circle cx="62" cy="58" r="14" fill="#B9572F"/><circle cx="160" cy="70" r="14" fill="#1E4D4F"/><circle cx="138" cy="134" r="14" fill="#E8A33D"/><circle cx="74" cy="124" r="12" fill="#5A2D4C"/>' +
        '<text x="62" y="63" font-size="12" text-anchor="middle" fill="#fff" font-weight="700" font-family="Plus Jakarta Sans">PR</text><text x="160" y="75" font-size="12" text-anchor="middle" fill="#fff" font-weight="700" font-family="Plus Jakarta Sans">AK</text>' +
        '<text x="138" y="139" font-size="12" text-anchor="middle" fill="#fff" font-weight="700" font-family="Plus Jakarta Sans">SN</text><text x="74" y="128" font-size="10" text-anchor="middle" fill="#fff" font-weight="700" font-family="Plus Jakarta Sans">MV</text>' +
        '<path d="M110 74c-6 0-10 4-10 10 0 7 10 16 10 16s10-9 10-16c0-6-4-10-10-10z" fill="#1E4D4F"/><circle cx="110" cy="84" r="3.4" fill="#fff"/></svg>' +
        "<h1>Moms near you</h1>" +
        '<p class="lead">Find moms in your neighbourhood for walks, playdates and chai. You\'re invisible until you choose otherwise.</p>' +
        '<div class="optin-list">' +
        '<div class="row"><span class="oi">' + icon("pin") + "</span><div><b>Neighbourhood only</b>Others see \"Koramangala area · ~1 km\" — never your exact location.</div></div>" +
        '<div class="row"><span class="oi">' + icon("hand") + "</span><div><b>Mutual hellos</b>Chat unlocks only when you both say hi.</div></div>" +
        '<div class="row"><span class="oi">' + icon("eyeoff") + "</span><div><b>Hide anytime</b>Turn this off in one tap from your profile.</div></div></div>" +
        '<div class="card toggle-row"><div class="grow"><b>Show me to moms near me</b><span>Off by default</span></div>' + switchEl(false, "nearby-on", "Show me to moms near me", ' id="nearby-toggle"') + "</div>" +
        "</div></div>" };
    }
    var moms = D.moms.filter(function (m) { return store.blocked.indexOf(m.id) < 0 && (!nearbyFilter || m.area === nearbyFilter); });
    var cards = moms.map(function (m) {
      var st = momStatus(m), h = hood(m.area);
      var action = st === "accepted"
        ? '<a class="btn btn-primary btn-sm" href="#chat/' + m.id + '" style="text-decoration:none">' + icon("chat") + "Message</a>"
        : st === "pending" ? '<button class="btn btn-ghost btn-sm" disabled>' + icon("clock") + "Hi sent</button>"
        : '<button class="btn btn-warm btn-sm" data-act="say-hi" data-id="' + m.id + '" id="hi-' + m.id + '">👋 Say hi</button>';
      var note = st === "accepted" ? icon("check") + "You both said hi — chat is open"
        : st === "pending" ? icon("lock") + "Chat unlocks when " + esc(m.nickname) + " says hi back"
        : icon("lock") + "Chat unlocks after you both say hi";
      return '<article class="card mom" id="mom-' + m.id + '"><div class="mom-top">' + avatar(m.nickname, m.hue, "lg") +
        '<div class="grow"><b>' + esc(m.nickname) + '</b><span class="loc">' + icon("pin") + "<span>" + esc(h.name) + ' · <span style="white-space:nowrap">' + esc(m.distance) + "</span></span></span></div>" +
        '<button class="icon-btn" style="width:34px;height:34px" data-act="mom-menu" data-id="' + m.id + '" aria-label="More options">' + icon("more") + "</button></div>" +
        '<div class="rows"><div class="r"><span class="k">Kids</span><div class="chips">' + m.kids.map(function (k) { return '<span class="tag marigold">' + esc(k) + "</span>"; }).join("") + "</div></div>" +
        '<div class="r"><span class="k">Speaks</span><div class="chips">' + m.languages.map(function (k) { return '<span class="tag teal">' + esc(k) + "</span>"; }).join("") + "</div></div>" +
        '<div class="r"><span class="k">Into</span><div class="chips">' + m.interests.map(function (k) { return '<span class="tag plum">' + esc(k) + "</span>"; }).join("") + "</div></div></div>" +
        '<div class="mom-actions">' + action + "</div>" +
        '<p class="status-note">' + note + "</p></article>";
    }).join("");
    var fh = nearbyFilter && hood(nearbyFilter);
    var head = '<div class="view"><header class="topbar"><h1>Moms nearby</h1><a class="icon-btn" href="#chats" aria-label="Messages">' + icon("chat") + "</a></header>" + cityStrip();
    return { tab: "nearby", html: head +
      '<div class="card map-card">' + mapSvg(nearbyFilter) +
      '<div class="map-legend"><span>' + icon("shield") + "Neighbourhoods only · never exact spots</span><span>" + (fh ? '<button class="link" data-act="hood-clear">Show all</button>' : "Tap an area") + "</span></div></div>" +
      '<div class="section-head" style="padding:18px 18px 0"><h2>' + (fh ? esc(fh.name) : "Say hi to a mom") + '</h2><span class="muted">' + moms.length + " shown</span></div>" +
      '<div class="privacy-strip">' + icon("eyeoff") + "You're visible as \"" + esc(store.profile.nickname) + " · " + esc(store.city) + ' · neighbourhood only". <a class="link" href="#me" style="margin-left:auto">Change</a></div>' +
      '<div class="mom-list">' + (cards || emptyState("🌿", "No moms shown here yet", "Try another area — more moms join every week.")) + "</div></div>" };
  };

  // "📍 Pune · Change" line under the Meetups / Nearby headers.
  function cityStrip(shown) {
    return '<p class="city-strip">' + icon("pin") + "<span>" + esc(shown || store.city) + '</span><button class="link" data-act="edit-city" id="change-city">Change</button>' +
      (isRealMode() ? "" : '<span class="tiny">· sample data (demo)</span>') + "</p>";
  }

  var meetupsSeg = "all";
  // ------------------------------------------------- live meetups (real mode)
  // 2026-12-28. Everything between here and V.meetups is real mode only and never
  // touches data.js people or events. Two listeners per city: /meetups and
  // /meetupRsvps. The count is simply the number of RSVP docs, so there is no
  // counter to drift or forge. Moms see a nickname, never a link to anonymous posts.
  var MEET_MAX_DAYS = 365;
  var meet = { key: null, list: null, rsvps: null, unsubs: [], failed: false, saving: {} };
  function meetMs(t) { return t && typeof t.toMillis === "function" ? t.toMillis() : (typeof t === "number" ? t : 0); }
  function myUid() { var B = window.Backend; return (B && B.user && B.user.uid) || ""; }
  function stopMeetups() {
    meet.unsubs.forEach(function (f) { f(); });
    meet = { key: null, list: null, rsvps: null, unsubs: [], failed: false, saving: {} };
  }
  // Called on render: (re)subscribes only when the mom or her city changed.
  function watchMeetups() {
    var B = window.Backend, uid = myUid();
    if (!isRealMode() || !uid || !hasCity() || !B.listenMeetups) return;
    var ck = cityKey(store.city), key = uid + "|" + ck;
    if (meet.key === key) return;
    stopMeetups();
    var mine = meet; mine.key = key;
    var got = function (field) { return function (items) {
      if (meet !== mine) return;
      mine[field] = items;
      var n = parseHash().name; if (mine.list && mine.rsvps && (n === "meetups" || n === "meetup")) rerender();
    }; };
    var fail = function (e) {
      if (meet !== mine || mine.failed) return;
      mine.failed = true; failToast("load meetups", null)(e);
      var n = parseHash().name; if (n === "meetups" || n === "meetup") rerender();
    };
    mine.unsubs = [B.listenMeetups(ck, got("list"), fail), B.listenRsvps(ck, got("rsvps"), fail)];
  }
  function meetById(id) { return (meet.list || []).filter(function (m) { return m.id === id && !meetHidden(m); })[0] || null; }
  function meetHidden(m) { return m.uid !== myUid() && isBlocked(m.host, m.uid); }
  function meetRsvps(id) { return (meet.rsvps || []).filter(function (r) { return r.meetup === id; }).sort(function (a, b) { return meetMs(a.createdAt) - meetMs(b.createdAt); }); }
  function meetGoing(id) { return meetRsvps(id).some(function (r) { return r.uid === myUid(); }); }
  // Upcoming in her city, soonest first. A cancelled one stays only for its host
  // and the moms who said they were going, so they find out.
  function liveMeetups() {
    var now = Date.now(), ck = cityKey(store.city);
    return (meet.list || []).filter(function (m) {
      return cityKey(m.city) === ck && meetMs(m.startsAt) > now && !meetHidden(m) &&
        (!m.cancelled || m.uid === myUid() || meetGoing(m.id));
    }).sort(function (a, b) { return meetMs(a.startsAt) - meetMs(b.startsAt); });
  }
  // startsAt is an absolute moment; it is always shown on the clock of the meetup's
  // own time zone (the host's), with the zone named when this phone's clock differs.
  function meetWhen(m) {
    var d = new Date(meetMs(m.startsAt));
    var f = function (o, tz) { if (tz) o.timeZone = tz; return new Intl.DateTimeFormat("en-US", o).format(d); };
    var tz = m.tz, stamp = function (z) { return f({ year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }, z); };
    try { stamp(tz); } catch (e) { tz = undefined; }
    var t = { hour: "numeric", minute: "2-digit" };
    if (tz && stamp(tz) !== stamp()) t.timeZoneName = "short";
    return { month: f({ month: "short" }, tz).toUpperCase(), date: f({ day: "numeric" }, tz), day: f({ weekday: "short" }, tz).toUpperCase(),
      time: f(t, tz), full: f({ weekday: "long", month: "long", day: "numeric", year: "numeric" }, tz) };
  }
  function meetTile(w) { return '<div class="date-tile"><div class="m">' + esc(w.month) + '</div><div class="d">' + esc(w.date) + '</div><div class="w">' + esc(w.day) + "</div></div>"; }
  function meetButton(m, going, block) {
    var cls = 'class="btn ' + (block ? "btn-block " : "btn-sm ");
    if (meet.saving[m.id]) return "<button " + cls + 'btn-ghost" disabled>Saving…</button>';
    if (m.uid === myUid()) return block ? "<button " + cls + 'btn-danger" data-act="meet-cancel" data-id="' + esc(m.id) + '" id="meet-cancel">Cancel this meetup</button>' : '<span class="tag marigold">You\'re hosting</span>';
    return "<button " + cls + (going ? "btn-ghost" : "btn-primary") + '" data-act="' + (going ? "meet-leave" : "meet-rsvp") + '" data-id="' + esc(m.id) + '" aria-pressed="' + going + '" id="meet-rsvp-' + esc(m.id) + '">' +
      (going ? icon("check") + (block ? "Going · tap to cancel" : "Going") : "RSVP") + "</button>";
  }
  // Loading / failed / not signed in: null once there is real data to show.
  function meetNotReady() {
    if (meet.failed) return emptyState("🌧️", "Couldn't load meetups", "Check your connection and try again.") +
      '<button class="btn btn-ghost btn-block" data-act="meet-retry" id="meet-retry">Try again</button>';
    return meet.list && meet.rsvps ? null : emptyState("🗓️", "Loading meetups in " + esc(store.city) + "…", "One moment.");
  }
  function liveMeetupsView() {
    watchMeetups();
    var wait = meetNotReady(), all = wait ? [] : liveMeetups();
    var mine = all.filter(function (m) { return meetGoing(m.id); });
    var goingTab = meetupsSeg === "going";
    var cards = (goingTab ? mine : all).map(function (m) {
      var w = meetWhen(m), going = meetGoing(m.id), n = meetRsvps(m.id).length;
      return '<article class="card event clickable" data-href="#meetup/' + esc(m.id) + '" id="event-' + esc(m.id) + '">' + meetTile(w) +
        '<div class="grow"><h3>' + esc(m.title) + "</h3>" +
        (m.cancelled ? '<p class="desc" style="color:var(--danger)"><b>Cancelled' + (m.uid === myUid() ? "" : " by the host") + "</b></p>" : "") +
        '<div class="meta"><span>' + icon("clock") + esc(w.time) + "</span><span>" + icon("pin") + esc(m.place) + "</span></div>" +
        '<div class="chips" style="margin-top:8px"><span class="tag teal">Hosted by ' + esc(m.host) + "</span></div>" +
        '<div class="event-foot"><span class="going">' + n + " going</span>" + (m.cancelled ? "" : meetButton(m, going, false)) + "</div></div></article>";
    }).join("");
    var empty = goingTab ? emptyState("🗓️", "Nothing yet", "Meetups you RSVP to show up here.")
      : emptyState("🗓️", "No meetups in " + esc(store.city) + " yet", "Be the first: pick a park or a café and a time.");
    var seg = function (v, label) { return '<button data-act="seg" data-v="' + v + '" aria-pressed="' + ((v === "going") === goingTab) + '">' + label + "</button>"; };
    return { tab: "meetups", html:
      '<div class="view"><header class="topbar"><h1>Meetups</h1></header>' + (isRealMode() ? cityStrip() : "") +
      '<p class="muted" style="padding:0 18px 14px;margin-top:-6px;font-size:14px">Small, mom-hosted, in public places in ' + esc(store.city) + ".</p>" +
      (wait ? "" : '<div class="seg">' + seg("all", "Upcoming") + seg("going", "Going (" + mine.length + ")") + "</div>") +
      '<div class="events" id="meetups-live">' + (wait || cards || empty) + "</div>" +
      // Shown only once the list is in: it used to slide away from under her tap.
      '<div class="card host-cta"' + (wait && !meet.failed ? ' style="visibility:hidden"' : "") + '><span style="font-size:28px">🪔</span><div class="grow"><b>Host a meetup</b><span>Stroller walk, chai morning, toy swap — you pick.</span></div><button class="btn btn-ghost btn-sm" data-act="create-meetup" id="host-meetup-btn">Start</button></div></div>' };
  }
  function liveMeetupView(id) {
    watchMeetups();
    var m = meetById(id), wait = meetNotReady(), mineToo = m && m.uid === myUid();
    var bar = '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title" style="flex:1">Meetup details</span>' +
      (m && !mineToo ? '<button class="icon-btn" data-act="meet-menu" data-id="' + esc(m.id) + '" id="meet-menu" aria-label="Report or block">' + icon("more") + "</button>" : "") + "</div>";
    if (wait || !m) return { tab: "meetups", html: bar + (wait || emptyState("🗓️", "This meetup isn't here", "It may have been removed.") +
      '<a class="btn btn-ghost btn-block" href="#meetups">See meetups</a>') + "</div>" };
    var w = meetWhen(m), going = meetGoing(id), rs = meetRsvps(id), past = meetMs(m.startsAt) <= Date.now();
    var shown = rs.filter(function (r) { return r.uid === myUid() || !isBlocked(r.name, r.uid); }), hiddenN = rs.length - shown.length;
    var row = "display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)";
    var foot = m.cancelled ? '<p id="meet-cancelled" style="padding:12px;border-radius:12px;background:var(--peach)"><b>This meetup is cancelled.</b> ' + (mineToo ? "Moms who said they were going see this." : "The host called it off, so please don't go.") + "</p>"
      : past ? '<p class="muted" id="meet-past">This meetup has already started.</p>'
      : meetButton(m, going, true) + (mineToo ? "" : '<p class="tiny" style="margin-top:8px">Signed-in moms can see the nicknames of who is going.</p>');
    return { tab: "meetups", html: bar + '<div style="padding:0 16px 24px"><article class="card" style="padding:18px;margin-bottom:14px">' +
      '<div style="display:flex;gap:14px;align-items:flex-start">' + meetTile(w) + '<h2 style="flex:1;min-width:0;overflow-wrap:anywhere;font-size:20px;font-family:var(--font-display)">' + esc(m.title) + "</h2></div>" +
      '<div class="event" style="display:block;padding:12px;margin:16px 0;background:var(--teal-soft);border-radius:10px"><div class="meta" style="font-size:14px;gap:8px;margin:0"><span>' + icon("clock") + esc(w.full + " · " + w.time) + "</span><span>" + icon("pin") + esc(m.place) + "</span></div></div>" +
      (m.desc ? '<h3 style="font-size:15px;margin-bottom:6px">About this meetup</h3><p style="font-size:14px;line-height:1.55;white-space:pre-line;overflow-wrap:anywhere">' + esc(m.desc) + "</p>" : "") +
      '<div style="display:flex;align-items:center;gap:12px;padding:12px;border:1px solid var(--line);border-radius:12px;margin:16px 0">' + avatar(m.host, "teal") + '<div><span class="tiny muted">Host</span><div style="font-weight:700">' + esc(m.host) + (mineToo ? " (you)" : "") + "</div></div></div>" +
      foot + "</article>" +
      '<div class="card" style="padding:16px"><h3 style="font-size:16px;margin:0 0 6px" id="meet-count">Going (' + rs.length + ')</h3><div class="attendee-list">' +
      (shown.map(function (r) { return '<div style="' + row + '">' + avatar(r.name, "teal", "sm") + "<b>" + esc(r.name) + "</b>" + (r.uid === myUid() ? ' <span class="tag teal">You</span>' : "") + "</div>"; }).join("") ||
        (hiddenN ? "" : '<p class="muted" style="font-size:14px">No RSVPs yet.</p>')) +
      (hiddenN ? '<p class="tiny" style="margin-top:8px">+ ' + hiddenN + " you blocked</p>" : "") + "</div></div>" +
      (modState.isMod ? '<button class="btn btn-danger btn-block" style="margin-top:14px" data-act="mod-meet-remove" data-id="' + esc(m.id) + '" id="meet-mod-remove">Remove meetup (moderator)</button>' : "") +
      '<p class="tiny" style="margin-top:14px">Meet in a public place, and tell someone at home where you are going.</p></div></div>' };
  }
  function ymd(d) { return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2); }
  function openHostSheet() {
    var tz = ""; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* old browser */ }
    var typed = meetDraft;
    var now = new Date(), last = new Date(now.getTime() + (MEET_MAX_DAYS - 1) * 864e5);
    openSheet('<h3>Host a meetup</h3><p class="muted">In ' + esc(store.city) + '. Small and casual is perfect.</p><div style="display:grid;gap:12px;margin-top:12px;text-align:left" id="meet-form">' +
      '<div class="field"><label for="meet-title">Title</label><input class="input" id="meet-title" placeholder="e.g. Chai &amp; stroller walk" maxlength="80"></div>' +
      '<div><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px"><div class="field" style="min-width:0"><label for="meet-date">Date</label><input type="date" class="input" id="meet-date" min="' + ymd(now) + '" max="' + ymd(last) + '"></div>' +
      '<div class="field" style="min-width:0"><label for="meet-time">Start time</label><input type="time" class="input" id="meet-time"></div></div>' + (tz ? '<p class="tiny" style="margin-top:4px">Your phone\'s time zone: ' + esc(tz.replace(/_/g, " ")) + "</p>" : "") + "</div>" +
      '<div class="field"><label for="meet-place">Public place</label><input class="input" id="meet-place" placeholder="e.g. Rose Garden, main gate" maxlength="100"><p class="hint">📍 A park, café or library. Never a home address.</p></div>' +
      '<div class="field"><label for="meet-desc">Short description</label><textarea class="input" id="meet-desc" placeholder="What to bring? What ages?" maxlength="600" style="min-height:70px"></textarea></div>' +
      '<p class="tiny" id="meet-host-note" style="padding:10px 12px;border-radius:12px;background:var(--teal-soft)">Signed-in moms will see your nickname, <b>' + esc(store.profile.nickname) + "</b>, as the host. We never link it to your anonymous posts. Please don't repeat details from those here.</p>" +
      '<button class="btn btn-primary btn-block" data-act="meet-save" id="meet-save">Publish meetup</button><button class="btn btn-ghost btn-block" data-act="sheet-close">Not now</button></div>');
    Object.keys(typed).forEach(function (id) { $("#" + id).value = typed[id]; });
  }
  // Posting on a bad line can take a while; tell her after 5 s instead of nothing.
  function slowNote() {
    var t = setTimeout(function () { toast("Not sent yet. Check your connection \u2014 still trying."); }, 5000);
    return function () { clearTimeout(t); };
  }
  // Success is only ever announced from the server's answer. Offline, Firestore
  // keeps waiting instead of failing, so after 10 s she is told it isn't saved yet.
  function meetWrite(p, what, el, done) {
    var slow = setTimeout(function () { toast("Not saved yet. Check your connection — still trying."); }, 10000);
    return p.then(function () { clearTimeout(slow); done(); }, function (e) { clearTimeout(slow); failToast(what, el)(e); });
  }
  function publishMeetup(el) {
    var v = function (id) { return $(id).value.trim(); }, bad = function (id, msg) { toast(msg); $(id).focus(); };
    var title = v("#meet-title"), date = v("#meet-date"), time = v("#meet-time"), place = v("#meet-place");
    if (title.length < 3) return bad("#meet-title", "Please add a title for your meetup");
    if (!date) return bad("#meet-date", "Please pick a date");
    if (!time) return bad("#meet-time", "Please pick a start time");
    var d = date.split("-"), t = time.split(":"), at = new Date(+d[0], +d[1] - 1, +d[2], +t[0], +t[1]).getTime();
    if (!(at > Date.now())) return bad("#meet-date", "Please pick a time in the future");
    if (at > Date.now() + MEET_MAX_DAYS * 864e5) return bad("#meet-date", "Please pick a date within the next year");
    if (place.length < 3) return bad("#meet-place", "Please add a public place");
    var tz = "UTC"; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz; } catch (e) { /* old browser */ }
    busy(el);
    meetWrite(window.Backend.addMeetup(myUid(), { host: cleanNick(store.profile.nickname) || "Mom", title: title, place: place, desc: v("#meet-desc"), city: store.city, cityKey: cityKey(store.city), tz: tz, startsAt: at }),
      "publish your meetup", el, function () { meetDraft = {}; meetupsSeg = "all"; if ($("#meet-form")) closeSheet(); go("#meetups"); toast("Your meetup is live 🌼"); });
  }
  function meetAct(act, id, el) {
    var B = window.Backend, m = meetById(id);
    if (act === "meet-retry") { stopMeetups(); rerender(); return; }
    if (!isRealMode() || !myUid()) { toast("Still connecting — try again in a moment"); return; }
    if (act === "meet-save") { publishMeetup(el); return; }
    if (act === "mod-meet-remove") {
      if (!window.confirm("Remove this meetup for everyone? Its RSVPs and reports will be deleted too.")) return;
      busy(el);
      meetWrite(B.removeMeetup(id), "remove the meetup", el, function () { delete modState.postCache["meetup:" + id]; if (parseHash().name === "meetup") go("#meetups"); toast("Meetup removed"); });
      return;
    }
    if (!m) { closeSheet(); toast("This meetup isn't here any more"); return; }
    if (act === "meet-menu") {
      // Same report flow as posts: the report's postId is "meetup:<id>" (see V.mod).
      reportSheet({ title: m.title, subject: "this meetup", author: m.host });
      $("#sheet").setAttribute("data-pid", "meetup:" + id);
      return;
    }
    if (act === "meet-rsvp") {
      openSheet("<h3>Going to " + esc(m.title) + '?</h3><p class="muted" id="meet-rsvp-note">Signed-in moms, including the host, will see your nickname, <b>' + esc(store.profile.nickname) + "</b>, on the list. It is never linked to your anonymous posts. You can cancel anytime.</p>" +
        '<div class="sheet-list"><button class="btn btn-primary btn-block" data-act="meet-going" data-id="' + esc(id) + '" id="meet-going">Yes, I\'m going</button><button class="btn btn-ghost btn-block" data-act="sheet-close">Not now</button></div>');
      return;
    }
    var write, what, ok;
    if (act === "meet-cancel") {
      if (!window.confirm("Cancel this meetup? Moms who said they are going will see it is cancelled. This can't be undone.")) return;
      write = function () { return B.cancelMeetup(id); }; what = "cancel your meetup"; ok = "Meetup cancelled";
    } else {
      var on = act === "meet-going";
      write = function () { return B.setRsvp(myUid(), cleanNick(store.profile.nickname) || "Mom", m, on); };
      what = on ? "save your RSVP" : "cancel your RSVP"; ok = on ? "You're on the list 🌼" : "RSVP cancelled";
    }
    if (meet.saving[id]) return;
    var saving = meet.saving; saving[id] = true;
    closeSheet(); rerender();
    var p = write(), free = function () { delete saving[id]; rerender(); };
    p.then(free, free);
    meetWrite(p, what, null, function () { toast(ok); });
  }

  V.meetups = function () {
    if (!hasCity()) return cityGate("meetups", "Meetups");
    if (liveOrLoading()) return liveMeetupsView();
    var head = '<div class="view"><header class="topbar"><h1>Meetups</h1></header>' + cityStrip() +
      '<p class="muted" style="padding:0 18px 14px;margin-top:-6px;font-size:14px">Small, mom-hosted, in public places in ' + esc(store.city) + ".</p>";
    var host = '<div class="card host-cta"><span style="font-size:28px">🪔</span><div class="grow"><b>Host a meetup</b><span>Stroller walk, chai morning, toy swap — you pick.</span></div><button class="btn btn-ghost btn-sm" data-act="create-meetup" id="host-meetup-btn">Start</button></div>';
    var all = allEvents();
    var evs = all.filter(function (e) {
      if (meetupsSeg === "going") return !!(store.rsvp && store.rsvp[e.id]);
      if (meetupsSeg === "city") {
        var c = (store.city || "").toLowerCase();
        return (e.city && e.city.toLowerCase() === c) || (e.place && e.place.toLowerCase().indexOf(c) >= 0);
      }
      return true;
    });
    var list = evs.map(function (e) {
      var going = !!(store.rsvp && store.rsvp[e.id]);
      var faces = (D.moms || []).slice(0, 3).map(function (m) { return avatar(m.nickname, m.hue, "sm"); }).join("");
      return '<article class="card event clickable" data-href="#meetup/' + e.id + '" id="event-' + e.id + '"><div class="date-tile"><div class="m">' + esc(e.month) + '</div><div class="d">' + esc(e.date) + '</div><div class="w">' + esc(e.day) + "</div></div>" +
        '<div class="grow"><h3>' + (e.emoji || "🗓️") + " " + esc(e.title) + "</h3>" +
        '<div class="meta"><span>' + icon("clock") + esc(e.time) + "</span><span>" + icon("pin") + esc(e.place) + "</span></div>" +
        '<p class="desc">' + esc(e.desc) + '</p><div class="chips" style="margin-top:8px;gap:6px">' + (e.tags || []).map(function (t) { return '<span class="tag">' + esc(t) + "</span>"; }).join("") + '<span class="tag teal">Hosted by ' + esc(e.host) + "</span></div>" +
        '<div class="event-foot"><span class="avatar-stack">' + faces + '</span><span class="going">' + ((e.going || 0) + (going ? 1 : 0)) + " going</span>" +
        '<button class="btn btn-primary btn-sm rsvp" data-act="rsvp" data-id="' + e.id + '" aria-pressed="' + going + '" id="rsvp-' + e.id + '">' + (going ? icon("check") + "Going" : "RSVP") + "</button></div></div></article>";
    }).join("");
    var goingCount = Object.keys(store.rsvp || {}).filter(function (k) { return store.rsvp[k]; }).length;
    var segs = '<div class="seg" role="tablist"><button data-act="seg" data-v="all" aria-pressed="' + (meetupsSeg === "all") + '">Upcoming</button><button data-act="seg" data-v="city" aria-pressed="' + (meetupsSeg === "city") + '">In ' + esc(store.city) + '</button><button data-act="seg" data-v="going" aria-pressed="' + (meetupsSeg === "going") + '">Going (' + goingCount + ")</button></div>";
    return { tab: "meetups", html: head + segs +
      '<div class="events">' + (list || emptyState("🗓️", "Nothing yet", "No meetups found. Host one for moms in your area!")) + "</div>" +
      host + "</div>" };
  };

  V.meetup = function (id) {
    if (liveOrLoading()) return hasCity() ? liveMeetupView(id) : V.meetups();
    var e = findEvent(id);
    if (!e) return V.meetups();
    var going = !!(store.rsvp && store.rsvp[e.id]);
    var totalGoing = (e.going || 0) + (going ? 1 : 0);
    var attendees = [];
    if (going) attendees.push({ nickname: store.profile.nickname || "You", hue: store.profile.hue || "teal", isYou: true });
    (D.moms || []).slice(0, 4).forEach(function (m) {
      attendees.push({ nickname: m.nickname, hue: m.hue, isYou: false });
    });
    var attendeeHtml = attendees.map(function (a) {
      return '<div style="display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);">' +
        avatar(a.isYou ? (store.profile.nickname || "You") : a.nickname, a.hue, "sm") +
        '<div><b>' + esc(a.nickname) + (a.isYou ? ' <span class="tag teal" style="font-size:11px;">You</span>' : "") + '</b></div>' +
      '</div>';
    }).join("");

    return { tab: "meetups", html:
      '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title">Meetup Details</span></div>' +
      '<div style="padding:0 16px 24px;">' +
      '<article class="card" style="padding:18px;margin-bottom:14px;">' +
        '<div style="display:flex;gap:14px;align-items:flex-start;">' +
          '<div class="date-tile"><div class="m">' + esc(e.month) + '</div><div class="d">' + esc(e.date) + '</div><div class="w">' + esc(e.day) + '</div></div>' +
          '<div style="flex:1;">' +
            '<h2 style="font-size:20px;font-family:var(--font-display);margin-bottom:8px;">' + (e.emoji || "🗓️") + " " + esc(e.title) + '</h2>' +
            '<div class="chips" style="gap:6px;margin-bottom:10px;">' + (e.tags || []).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join("") + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="meta" style="font-size:14px;display:grid;gap:8px;margin:16px 0;padding:12px;background:var(--sand-1);border-radius:10px;">' +
          '<div style="display:flex;gap:8px;align-items:center;">' + icon("clock") + '<span>' + esc(e.time) + '</span></div>' +
          '<div style="display:flex;gap:8px;align-items:center;">' + icon("pin") + '<span>' + esc(e.place) + '</span></div>' +
        '</div>' +
        '<div style="margin:16px 0;">' +
          '<h3 style="font-size:15px;margin-bottom:6px;">About this meetup</h3>' +
          '<p style="font-size:14px;line-height:1.55;color:#4A3B34;">' + esc(e.desc) + '</p>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:12px;padding:12px;border:1px solid var(--line);border-radius:12px;margin:16px 0;">' +
          avatar(e.host, e.hue) +
          '<div><span class="tiny muted">Host</span><div style="font-weight:700;">' + esc(e.host) + '</div></div>' +
        '</div>' +
        '<div style="margin-top:20px;">' +
          '<button class="btn ' + (going ? "btn-ghost" : "btn-primary") + ' btn-block" data-act="rsvp" data-id="' + e.id + '" id="detail-rsvp-' + e.id + '">' +
            (going ? icon("check") + "Going · Tap to cancel" : "RSVP / Going") +
          '</button>' +
        '</div>' +
      '</article>' +
      '<div class="card" style="padding:16px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">' +
          '<h3 style="font-size:16px;margin:0;">Attendees (' + totalGoing + ')</h3>' +
          '<span class="tiny muted">' + (going ? "You are attending" : "Join them!") + '</span>' +
        '</div>' +
        '<div class="attendee-list">' + attendeeHtml + '</div>' +
      '</div>' +
      '</div></div>'
    };
  };

  var MOCK_REPLIES = ["That sounds lovely 😊", "Haha same here! Toddler life 😅", "Yes! Let's do it. Saturday works for me.", "Aww thank you, that means a lot 💛", "I'll bring the chai ☕"];
  // ---- Hellos and private chat, real mode (2026-12-28). Mirrors what the server has:
  // out / inn = hellos she sent / got, by the other mom's uid; chats = inbox lines by
  // chat id; priv = her own block / ignore / read marks by uid (null = not known yet).
  // Kept in memory only and dropped on every auth change, so nothing of it, drafts
  // included, can show for the next account on this device. data.js moms never appear.
  var CHAT_MAX = 1000, REPORT_LAST = 20;
  function freshChat() { return { out: null, inn: null, chats: null, priv: null, unsubs: [], openId: null, unsubMsgs: null, msgs: null, error: false, drafts: {}, busy: {}, marked: null, report: null }; }
  var chat = freshChat();
  function chatReady() { return !!(chat.out && chat.inn && chat.chats && chat.priv); }
  function privOf(uid) { return (chat.priv && chat.priv[uid]) || {}; }
  // By nickname: blocked on this device from a post. By uid: blocked on the server.
  function isBlocked(name, uid) { return !!(name && store.blocked.indexOf(name) >= 0) || !!(uid && (store.blocked.indexOf(uid) >= 0 || privOf(uid).blocked)); }
  function chatBlocks() { return Object.keys(chat.priv || {}).filter(function (u) { return chat.priv[u].blocked; }); }
  function hiState(uid) { return !chatReady() ? "" : chat.inn[uid] ? (chat.out[uid] ? "open" : "waiting") : chat.out[uid] ? "sent" : "none"; }
  function chatName(uid) {
    var n = chat.inn && chat.inn[uid] ? chat.inn[uid].name : privOf(uid).name;
    if (!n && near.moms) near.moms.list.forEach(function (m) { if (m.id === uid) n = m.nickname; });
    return n || "Mom";
  }
  function chatLine(uid) { return chat.chats[window.Backend.chatId(myUid(), uid)]; }
  function chatAt(uid) { var c = chatLine(uid); return c ? meetMs(c.lastAt) : Math.max(meetMs(chat.inn[uid].createdAt), meetMs(chat.out[uid].createdAt)); }
  function newestFirst(at) { return function (a, b) { return at(b) - at(a); }; }
  function helloIds() {
    if (!chatReady()) return [];
    return Object.keys(chat.inn).filter(function (u) { return !chat.out[u] && !privOf(u).ignored && !isBlocked(chat.inn[u].name, u); })
      .sort(newestFirst(function (u) { return meetMs(chat.inn[u].createdAt); }));
  }
  function chatIds() {
    if (!chatReady()) return [];
    return Object.keys(chat.inn).filter(function (u) { return chat.out[u] && !privOf(u).blocked; }).sort(newestFirst(chatAt));
  }
  // Unread: the last message is hers and newer than my read mark, or she just said hi back.
  function chatUnread(uid) {
    var c = chatLine(uid), read = meetMs(privOf(uid).readAt);
    return c ? c.lastFrom === uid && meetMs(c.lastAt) > read : !read && meetMs(chat.inn[uid].createdAt) > meetMs(chat.out[uid].createdAt);
  }
  function chatNews() { return helloIds().length > 0 || chatIds().some(chatUnread); }
  function stopMsgs() { if (chat.unsubMsgs) chat.unsubMsgs(); chat.unsubMsgs = null; chat.openId = null; }
  function syncChats(keep) {
    var B = window.Backend;
    chat.unsubs.forEach(function (f) { f(); }); chat.unsubs = [];
    stopMsgs();
    if (!keep) {
      chat = freshChat();
      var sheet = $("#sheet");  // an open or just-closed chat sheet can hold names and messages
      if (sheet && sheet.querySelector('[data-act^="chat-"]')) { closeSheet(); sheet.innerHTML = ""; }
    }
    chat.error = false;
    if (!B.user || !B.listenHellos || !hasAccess()) return;
    var uid = B.user.uid, mine = chat;
    var got = function (field, key) { return function (items) {
      if (chat !== mine) return;
      var before = chatBlocks().join(), map = {};
      items.forEach(function (x) { map[x[key]] = x; });
      chat[field] = map; chatChanged();
      if (chatBlocks().join() !== before && ["home", "circle", "meetups", "meetup", "me"].indexOf(parseHash().name) >= 0) rerender();
    }; };
    chat.unsubs = [B.listenHellos(uid, "from", got("out", "to"), chatFailed(mine)), B.listenHellos(uid, "to", got("inn", "from"), chatFailed(mine)),
      B.listenChats(uid, got("chats", "id"), chatFailed(mine)), B.listenChatPrivate(uid, got("priv", "id"), chatFailed(mine))];
    if (parseHash().name === "chat") rerender();
  }
  function chatFailed(mine) { return function (e) {
    console.error("MomSakhi: chat listener failed", e);
    if (chat === mine) { chat.error = true; chatChanged(); }
  }; }
  function watchMsgs(uid) {
    if (chat.openId === uid && chat.unsubMsgs) return;
    stopMsgs(); chat.msgs = null; chat.openId = uid;
    var mine = chat;
    chat.unsubMsgs = window.Backend.listenMessages(window.Backend.chatId(myUid(), uid), function (items) {
      if (chat !== mine || chat.openId !== uid) return;
      chat.msgs = items; chatChanged();
    }, chatFailed(mine));
  }
  // New data: only the messages are swapped while she has the chat open, so what she is
  // typing (and her keyboard) stays put.
  function chatChanged() {
    var r = parseHash(), dot = $("#open-chats .dot"), box = $("#msgs"), scr = $("#screen");
    if (dot) dot.hidden = !chatNews();
    if (r.name === "chats" || r.name === "nearby") rerender();
    if (r.name !== "chat") return;
    if (box && $("#chat-text") && hiState(r.arg) === "open" && !privOf(r.arg).blocked && !chat.error) {
      var low = scr.scrollHeight - scr.scrollTop - scr.clientHeight < 120;
      box.innerHTML = msgsHtml(r.arg);
      $("#chat-send").disabled = !!chat.busy[r.arg];
      if (low) scr.scrollTop = scr.scrollHeight;
    } else rerender();
    markRead(r.arg);
  }
  // Private to her: the other mom gets no read receipt.
  function markRead(uid) {
    if (document.hidden || hiState(uid) !== "open" || !chat.msgs || !chatUnread(uid)) return;
    var key = uid + (chatLine(uid) || {}).lastId;
    if (chat.marked === key) return;
    chat.marked = key;
    window.Backend.setChatPrivate(myUid(), uid, { name: chatName(uid), read: true }).catch(function (e) { console.warn("MomSakhi: couldn't save the read mark", e); });
  }
  // A block (hers or mine) is refused by the server; don't suggest trying again.
  function chatFail(what) { return function (e) {
    if (errCode(e) !== "permission-denied") return failToast(what, null)(e);
    console.error("MomSakhi: couldn't " + what, e); toast("Couldn't " + what + ". It can't be delivered to this mom.");
  }; }
  // One write per mom at a time; ok() runs only once the server has it.
  function chatWrite(uid, el, p, what, ok) {
    var mine = chat; chat.busy[uid] = true; busy(el);
    var slow = setTimeout(function () { if (chat === mine) toast("Not saved yet. Check your connection — still trying."); }, 10000);
    var end = function (f) { return function (x) { clearTimeout(slow); if (chat !== mine) return; delete chat.busy[uid]; el.disabled = false; f(x); chatChanged(); }; };
    p.then(end(ok), end(chatFail(what)));
  }
  function hiButton(uid, label) {
    return '<button class="btn btn-warm btn-sm" data-act="hi" data-id="' + esc(uid) + '"' + (chat.busy[uid] ? " disabled" : "") + ">👋 " + label + "</button>";
  }
  function hiActions(uid) {
    var st = hiState(uid);
    if (!st) return "";
    return '<div class="mom-actions">' + (st === "open" ? '<a class="btn btn-primary btn-sm" href="#chat/' + esc(uid) + '" style="text-decoration:none">' + icon("chat") + "Message</a>"
      : st === "sent" ? '<p class="tiny">👋 Hi sent. Chat opens if she says hi back.</p>'
      : hiButton(uid, st === "waiting" && !privOf(uid).ignored ? "Say hi back" : "Say hi")) + "</div>";
  }
  function helloCard(uid) {
    var h = chat.inn[uid], off = chat.busy[uid] ? " disabled" : "";
    return '<article class="card mom hello-card"><div class="mom-top">' + avatar(h.name, "marigold", "lg") + '<div class="grow"><b>' + esc(h.name) + ' said hi 👋</b><span class="loc">' + esc(formatTime(h.createdAt)) + "</span></div>" +
      '<button class="icon-btn" data-act="hi-menu" data-id="' + esc(uid) + '" aria-label="Block">' + icon("more") + "</button></div>" +
      '<p class="tiny" style="margin-top:10px">Say hi back to open a private chat. If you ignore it, we won\'t tell her.</p>' +
      '<div class="mom-actions">' + hiButton(uid, "Say hi back") + '<button class="btn btn-ghost btn-sm" data-act="hi-ignore" data-id="' + esc(uid) + '"' + off + ">Ignore</button></div></article>";
  }
  function msgsHtml(uid) {
    var day = "", list = chat.msgs;
    return '<div class="safety-pill">For your safety, don\'t share your address or money details. Block or report anytime from ⋯</div>' +
      (!list ? '<p class="tiny" style="text-align:center">Loading…</p>' : !list.length ? '<p class="tiny" style="text-align:center" id="chat-empty">You both said hi. Write the first message.</p>'
        : (list.length >= 200 ? '<p class="tiny" style="text-align:center">Showing the latest 200 messages</p>' : "") + list.map(function (m) {
          var at = new Date(meetMs(m.createdAt)), d = fmtDay(at.getTime()), sep = d !== day ? '<div class="day-sep">' + (d === fmtDay(Date.now()) ? "Today" : esc(d)) + "</div>" : "";
          day = d;
          return sep + '<div class="msg ' + (m.from === uid ? "them" : "me") + '">' + esc(m.text) + '<span class="t">' + esc(at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) + "</span></div>";
        }).join(""));
  }
  function chatNotReady() {
    return chat.error ? emptyState("💬", "Couldn't load your messages", "Check your connection and try again.") + '<button class="btn btn-ghost btn-sm" data-act="chat-retry" id="chat-retry" style="justify-self:center">Try again</button>'
      : chatReady() ? "" : '<p class="tiny" style="text-align:center">Loading…</p>';
  }
  function liveChat(uid) {
    var wait = chatNotReady(), st = hiState(uid), blocked = privOf(uid).blocked, name = chatName(uid);
    var note = function (title, text, btn) { return '<div class="blocked-note"><p><b>' + title + '</b></p><p class="tiny">' + text + "</p>" + (btn || "") + "</div>"; };
    var open = !wait && !blocked && st === "open", body;
    if (open) watchMsgs(uid);
    if (wait) body = '<div class="inbox" style="padding-top:20px">' + wait + "</div>";
    else if (blocked) body = note("You blocked " + esc(name), "Neither of you can send messages or hellos to the other.", '<button class="btn btn-ghost btn-sm" style="margin-top:12px" data-act="chat-unblock" data-id="' + esc(uid) + '">Unblock</button>');
    else if (open) body = '<div class="msgs" id="msgs">' + msgsHtml(uid) + "</div>" +
      '<div class="chat-input"><p class="tiny" id="chat-count" style="text-align:right"></p><div class="reply-inner"><textarea id="chat-text" data-input="chat-text" data-id="' + esc(uid) + '" rows="1" maxlength="' + CHAT_MAX + '" placeholder="Message ' + esc(name) + '…" aria-label="Message">' + esc(chat.drafts[uid] || "") + '</textarea><button class="send-btn" data-act="chat-send" data-id="' + esc(uid) + '" aria-label="Send" id="chat-send"' + (chat.busy[uid] ? " disabled" : "") + ">" + icon("send") + "</button></div></div>";
    else if (st === "waiting") body = '<div class="inbox" style="padding-top:14px">' + helloCard(uid) + "</div>";
    else body = note("Chat is locked", st === "sent" ? "Your hi is sent. Chat opens if she says hi back." : "Chat opens once you both say hi.", '<a class="btn btn-warm btn-sm" style="margin-top:12px;text-decoration:none" href="#nearby">Go to Nearby</a>');
    return { tab: null, after: open ? function () { var el = $("#screen"); el.scrollTop = el.scrollHeight; markRead(uid); } : null, html:
      '<div class="view chat-view" style="padding-bottom:0"><div class="chat-head"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + "</button>" +
      (open || blocked ? avatar(name, "teal") + '<div class="grow"><b>' + esc(name) + "</b></div>" : '<div class="grow"><b>Messages</b></div>') +
      (open ? '<button class="icon-btn" data-act="chat-menu" data-id="' + esc(uid) + '" aria-label="Block or report" id="chat-menu">' + icon("more") + "</button>" : "") + "</div>" + body + "</div>" };
  }
  function liveChats() {
    var wait = chatNotReady(), rows = "", hellos = "", sent = 0;
    if (!wait) {
      hellos = helloIds().map(helloCard).join("");
      rows = chatIds().map(function (u) {
        var c = chatLine(u), n = chatUnread(u), text = c ? (c.lastFrom === u ? "" : "You: ") + c.lastText : "You both said hi. Write the first message.";
        return '<a class="card inbox-row' + (n ? " unread" : "") + '" href="#chat/' + esc(u) + '" style="text-decoration:none;color:inherit">' + avatar(chatName(u), "teal") + '<div class="grow"><b>' + esc(chatName(u)) + "</b><span>" + esc(text) + "</span></div>" +
          (n ? '<span class="tag marigold">New</span>' : '<span class="tiny">' + esc(formatTime(chatAt(u))) + "</span>") + "</a>";
      }).join("");
      sent = Object.keys(chat.out).filter(function (u) { return !chat.inn[u] && !privOf(u).blocked; }).length;
    }
    return { tab: null, html:
      '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title">Messages</span></div>' +
      '<div class="inbox" id="inbox">' + (wait || (hellos + rows) || emptyState("💬", "No chats yet", "Turn on Nearby and say hi to a mom in your city. Chat opens when she says hi back.")) + "</div>" +
      (sent ? '<p class="footer-note">' + sent + " hello" + (sent > 1 ? "s" : "") + " waiting for a reply</p>" : "") +
      '<p class="footer-note">Only moms you\'ve both said hi to can message you.</p></div>' };
  }
  function chatAct(act, uid, el) {
    var B = window.Backend, me = myUid(), name = chatName(uid);
    if (act === "chat-retry") { syncNearby(true); rerender(); return; }
    if (act === "chat-menu" || act === "hi-menu") {
      openSheet("<h3>" + esc(name) + '</h3><div class="sheet-list">' +
        (act === "chat-menu" ? '<button class="sheet-item" data-act="chat-report" data-id="' + esc(uid) + '" id="chat-report">' + icon("flag") + "<span>Report this chat<small>See what a moderator gets before you send</small></span></button>" : "") +
        '<button class="sheet-item danger" data-act="chat-block" data-id="' + esc(uid) + '" id="chat-block">' + icon("block") + "<span>Block " + esc(name) + "<small>Neither of you can send messages or hellos to the other</small></span></button>" +
        '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button></div>");
      return;
    }
    if (act === "chat-report") {
      var last = (chat.msgs || []).slice(-REPORT_LAST);
      chat.report = { uid: uid, ids: last.map(function (m) { return m.id; }) };
      openSheet("<h3>Report this chat</h3>" +
        '<p class="tiny" id="report-what">A moderator will see: the reason you pick, ' + esc(name) + "'s nickname, both account IDs, and " +
        (last.length ? (last.length === 1 ? "the 1 message below" : "the " + last.length + " messages below, from both of you,") + " with times. Nothing else in this chat, and nothing sent later." : "no messages, because there are none yet.") + " " + esc(name) + " won't be told.</p>" +
        (last.length ? '<div id="report-preview" class="report-preview">' + last.map(function (m) { return "<p><b>" + (m.from === uid ? esc(name) : "You") + ":</b> " + esc(m.text) + "</p>"; }).join("") + "</div>" : "") +
        '<p class="tiny"><b>Pick a reason to send the report</b></p><div class="sheet-list report-reasons">' +
        REPORT_REASONS.map(function (r) { return '<button class="sheet-item" data-act="chat-report-send" data-id="' + esc(uid) + '">' + icon("flag") + "<span>" + r + "</span></button>"; }).join("") +
        '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button></div>");
      return;
    }
    if (!me || chat.busy[uid]) return;
    if (act === "chat-send") {
      var text = $("#chat-text").value.trim().slice(0, CHAT_MAX);
      if (!text) { $("#chat-text").focus(); return; }
      chat.drafts[uid] = $("#chat-text").value;
      chatWrite(uid, el, B.sendMessage(me, uid, text), "send your message", function () {
        var ta = $("#chat-text"), here = ta && ta.getAttribute("data-id") === uid;
        if ((chat.drafts[uid] || "").trim() !== text) return;  // she typed on meanwhile
        chat.drafts[uid] = "";
        if (here) { ta.value = ""; ta.style.height = "auto"; $("#chat-count").textContent = ""; $("#screen").scrollTop = $("#screen").scrollHeight; }
      });
    } else if (act === "hi") {
      var back = !!chat.inn[uid], nick = (near.mine && near.mine.nickname) || cleanNick(store.profile.nickname) || "Mom";
      chatWrite(uid, el, B.sayHi(me, uid, nick), "send your hi", function () {
        toast(back ? "You both said hi. Chat is open 🎉" : "Hi sent 👋"); if (back) go("#chat/" + uid);
      });
    } else if (act === "hi-ignore") {
      chatWrite(uid, el, B.setChatPrivate(me, uid, { name: name, ignored: true }), "ignore this hi", function () { toast("Ignored. She won't be told."); });
    } else if (act === "chat-block" || act === "chat-unblock") {
      var on = act === "chat-block";
      chatWrite(uid, el, B.setChatPrivate(me, uid, { name: name, blocked: on }), (on ? "block " : "unblock ") + name, function () { closeSheet(); toast(name + (on ? " is blocked" : " is unblocked")); });
    } else if (act === "chat-report-send") {
      var rep = chat.report; if (!rep || rep.uid !== uid) return;
      chatWrite(uid, el, B.reportChat(me, uid, name, el.textContent.trim(), rep.ids), "send your report", function () { closeSheet(); toast("Thanks — a moderator will review within 24h"); });
    }
  }
  var REPORT_REASONS = ["Unkind or shaming", "Harassment or bullying", "Unsafe advice", "Spam or selling", "Not a mom / fake profile", "Something else"];
  // Moderation: a chat report. Moderators can open only the messages it names.
  function modChat(r) {
    var ids = r.messages || [], key = r.id + ":" + ids.join(), list = modState.postCache[key];
    if (list === undefined && !modState.fetching[key]) {
      modState.fetching[key] = true;
      window.Backend.getMessages(String(r.postId).slice(5), ids).then(function (m) { return m; }, function (e) { console.error("MomSakhi: couldn't load reported messages", e); return null; })
        .then(function (m) { modState.postCache[key] = m; if (parseHash().name === "mod") rerender(); });
    }
    return '<article class="card mod-item" id="mod-' + esc(r.id) + '"><div class="mod-meta"><span class="tag marigold">' + esc(r.reason) + '</span><span class="tiny">' + esc(formatTime(r.createdAt)) + "</span></div>" +
      '<h3 class="mod-title">Private chat with ' + esc(r.aboutName) + '</h3><p class="tiny" style="word-break:break-all">Reported account: ' + esc(r.about) + "<br>Reported by: " + esc(r.reporterUid) + "</p>" +
      (list === undefined ? '<p class="tiny">Loading…</p>' : !list ? '<p class="tiny">Couldn\'t load the messages. Reload to try again.</p>' : !list.length ? '<p class="tiny">No messages in this report.</p>'
        : '<div class="report-preview">' + list.map(function (m) { return "<p><b>" + (m.from === r.about ? esc(r.aboutName) : "Reporter") + ":</b> " + esc(m.text) + ' <span class="tiny">' + esc(formatTime(m.createdAt)) + "</span></p>"; }).join("") + "</div>") +
      '<div class="mod-actions"><button class="btn btn-ghost btn-sm" data-act="mod-keep" data-id="' + esc(r.id) + '">Close report</button></div><p class="tiny">Closing it also closes these messages to moderators.</p></article>';
  }
  V.chat = function (id) {
    if (isRealMode()) return liveChat(id);
    var m = mom(id);
    if (!m) return V.chats();
    var blocked = store.blocked.indexOf(id) >= 0;
    var st = momStatus(m);
    if (!store.chats[id]) store.chats[id] = (D.chats[id] || []).slice();
    var msgs = store.chats[id].map(function (x) {
      return '<div class="msg ' + x.from + '">' + esc(x.text) + '<span class="t">' + esc(x.time) + "</span></div>";
    }).join("");
    var body;
    if (blocked) body = '<div class="blocked-note">' + icon("block", "") .replace('class=""', 'style="width:34px;height:34px"') + "<p style=\"margin-top:8px\"><b>You blocked " + esc(m.nickname) + "</b></p><p class=\"tiny\">She can't see your profile or message you. You can unblock from settings.</p></div>";
    else if (st !== "accepted") body = '<div class="blocked-note">' + icon("lock", "").replace('class=""', 'style="width:34px;height:34px"') + '<p style="margin-top:8px"><b>Chat is locked</b></p><p class="tiny">Chat unlocks once you both say hi.</p><a class="btn btn-warm btn-sm" style="margin-top:12px;text-decoration:none" href="#nearby">Go to Nearby</a></div>';
    else body = '<div class="msgs" id="msgs"><div class="safety-pill">🔒 You both said hi. Meet in public places first, and you can block or report anytime from ⋯</div><div class="day-sep">Today</div>' + msgs + "</div>" +
      '<div class="chat-input"><div class="reply-inner"><textarea id="chat-text" rows="1" placeholder="Message ' + esc(m.nickname) + '…" aria-label="Message"></textarea><button class="send-btn" data-act="chat-send" data-id="' + id + '" aria-label="Send" id="chat-send">' + icon("send") + "</button></div></div>";
    return { tab: null, after: function () { var el = $("#screen"); el.scrollTop = el.scrollHeight; }, html:
      '<div class="view chat-view" style="padding-bottom:0"><div class="chat-head"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + "</button>" + avatar(m.nickname, m.hue) +
      '<div class="grow"><b>' + esc(m.nickname) + "</b><span>" + esc(hood(m.area).name) + " · " + esc(m.kids.join(", ")) + "</span></div>" +
      '<button class="icon-btn" data-act="chat-menu" data-id="' + id + '" aria-label="Block or report" id="chat-menu">' + icon("more") + "</button></div>" + body + "</div>" };
  };

  V.chats = function () {
    if (isRealMode()) return liveChats();
    var rows = D.moms.filter(function (m) { return momStatus(m) === "accepted" && store.blocked.indexOf(m.id) < 0; }).map(function (m) {
      var msgs = store.chats[m.id] || D.chats[m.id] || [];
      var last = msgs[msgs.length - 1];
      return '<a class="card inbox-row" href="#chat/' + m.id + '" style="text-decoration:none;color:inherit">' + avatar(m.nickname, m.hue) + '<div class="grow"><b>' + esc(m.nickname) + "</b><span>" + esc(last ? last.text : "You both said hi — start the conversation!") + "</span></div>" + icon("chevron", "").replace('class=""', 'style="width:18px;height:18px;color:var(--ink-3)"') + "</a>";
    }).join("");
    var pending = D.moms.filter(function (m) { return momStatus(m) === "pending"; }).length;
    return { tab: null, html:
      '<div class="view"><div class="backbar"><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + '</button><span class="title">Messages</span></div>' +
      '<div class="inbox">' + (rows || emptyState("💬", "No chats yet", "Say hi to a mom nearby — chat opens when she says hi back.")) + "</div>" +
      (pending ? '<p class="footer-note">' + pending + " hello" + (pending > 1 ? "s" : "") + " waiting for a reply</p>" : "") +
      '<p class="footer-note">Only moms you\'ve both said hi to can message you.</p>' +
      '<p class="footer-note" id="chats-demo-note">Sample chats with fictional moms (demo)</p></div>' };
  };


    // Helplines verified 2026-10-09 against official pages:
  // - India: Tele-MANAS 14416 / 1-800-891-4416 (telemanas.mohfw.gov.in), KIRAN 1800-599-0019 (disabilityaffairs.gov.in).
  // - USA: 988 (988lifeline.org), NMMHH 1-833-852-6262 (mchb.hrsa.gov), PSI 1-800-944-4773 (postpartum.net).
  // - UK: NHS 111 (nhs.uk), Samaritans 116 123 (samaritans.org), PANDAS UK 0808 1961 776 (pandasfoundation.org.uk).
  // - Canada: 988 (988.ca), PSI text line (postpartum.net).
  // - Australia: PANDA 1300 726 306 (panda.org.au), Lifeline 13 11 14 (lifeline.org.au).
  // - UAE: Estijaba 800-1717 (doh.gov.ae).
  // - Singapore: SOS 1-767 (sos.org.sg), IMH 6389-2222 (imh.com.sg).
  // - Germany: TelefonSeelsorge 0800 111 0 111 (telefonseelsorge.de).
  // - New Zealand: 1737 (1737.org.nz), PlunketLine 0800 933 922 (plunket.org.nz).
  V.safety = function () {
    var ccode = store.safetyCountry || deriveCountry(store.city || (store.profile && store.profile.city));
    var pickHtml = '<div style="margin:16px 0;text-align:center"><label for="safety-country-select" style="font-size:14px" class="muted">Showing helplines for: </label><select id="safety-country-select" style="font-size:14px;background:none;border:none;border-bottom:1px solid var(--ink-4);color:var(--ink-1);font-weight:600;padding:2px;cursor:pointer">';
    var fall = '<option value=""' + (!HELPLINES[ccode] ? ' selected' : '') + '>Other / Unknown</option>';
    for (var k in HELPLINES) {
      pickHtml += '<option value="' + k + '"' + (ccode === k ? ' selected' : '') + '>' + esc(HELPLINES[k].name) + '</option>';
    }
    pickHtml += fall + '</select></div>';

    var cinfo = HELPLINES[ccode];
    var listHtml = cinfo ? cinfo.html :
      '<div class="settings-group"><h3>Find a Helpline</h3><p class="muted" style="font-size:13px;margin:0 4px 8px">Search for mental health support in your country</p><div class="card"><a class="link-row" href="https://findahelpline.com/" target="_blank" rel="noopener" style="text-decoration:none;color:inherit">' + icon("search") + '<span class="grow">Visit findahelpline.com</span>' + icon("chevron") + "</a></div></div>";

    var em = cinfo ? cinfo.em : "your local emergency number";

    return { tab: "me", html:
      '<div class="view"><header class="topbar"><h1>Safety centre</h1><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + "</button></header>" +
      '<div class="card" style="margin-top:20px;text-align:center">' +
      '<div style="font-size:32px;margin-bottom:12px">🤍</div>' +
      '<h2 style="margin-bottom:8px">You deserve support right away</h2>' +
      '<p class="muted">Free, confidential, and open 24/7.</p></div>' +
      pickHtml + listHtml +
      '<p class="footer-note">If you or your baby are in immediate danger, call ' + esc(em) + '.<br><br>Moms supporting moms — not a replacement for your doctor or therapist.</p>' +
      "</div>" };
  };

  // #privacy: plain, warm Privacy & Terms, linked from the welcome screen, the
  // feedback footer and a Me row. Every "what we store" line mirrors what
  // backend.js actually writes (profiles incl. Google fullName/email, named
  // posts/replies with uid, anonymous ones WITHOUT uid plus a moderator-only
  // /postAuthors record, reactions, reports, feedback with page + browser) and
  // firestore.rules (profiles are owner-only, so other moms never read an email).
  // Never claim more than the rules deliver: anonymous means "other moms see
  // Anonymous mom", moderators CAN see who wrote it; sign-in is not identity or
  // gender verification. privacy/index.html is a static, no-JS copy of this page
  // (served at /privacy/) -- keep the two in sync (a unit test checks key lines).
  // Deliberately no email address and no mail link: deletion requests go through
  // "Send feedback" while signed in, which ties the request to her account uid.
  // NOT LEGAL ADVICE: a plain-language draft for a small beta. Have a lawyer review
  // it (incl. India's DPDP Act and GDPR/US state laws for moms abroad) before launch.
  var PRIVACY_UPDATED = "1 January 2027";
  function privacySection(emoji, title, body) {
    return '<section class="settings-group privacy-sec"><h3><span aria-hidden="true">' + emoji + "</span> " + title + '</h3><div class="card privacy-card">' + body + "</div></section>";
  }
  V.privacy = function () {
    var name = esc(BRAND.name);
    return { tab: null, html:
      '<div class="view privacy-view"><header class="topbar"><h1>Privacy &amp; Terms</h1><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + "</button></header>" +
      '<div class="card privacy-intro"><div style="font-size:30px;margin-bottom:8px" aria-hidden="true">🤍</div>' +
      "<p>" + name + " is a small, kind corner of the internet for moms. Here is, in plain words, who can join, what we keep, who sees what, and the few rules that keep it safe.</p></div>" +
      privacySection("🌸", "Who can join",
        "<p>" + name + " is for women aged 18 and over who are moms or moms-to-be. One account per person, please.</p>" +
        "<p>During the open beta, any mom can join by signing in with Google \u2014 no invite code needed.</p>" +
        "<p>Signing in with Google only tells us you have a Google account \u2014 we don\u2019t check identity or gender. " + name + " is a moderated community, so please keep it kind and report anything that feels off.</p>") +
      privacySection("🗂️", "What we store",
        "<p>When you sign in with Google, we receive your <b>name, email address and profile photo</b> from Google. We keep your name and email on your private profile so we know the account is yours.</p>" +
        "<p>We also store what you add: your nickname, the stages and languages you pick, your <b>city if you add it</b>, your <b>posts and replies</b> (any photo you attach to a post, and whether each one is anonymous), the <b>reactions</b> you give, any posts you report, <b>meetups</b> you host or RSVP to, the <b>hellos and private messages</b> you send, which moms you ignore or block, the posts you <b>save or hide</b>, and <b>feedback notes</b> you send (with the page you sent them from and your browser type).</p>" +
        "<p>When you join with an invite code, we also note <b>which code you used and when you joined</b>, so moderators can manage beta invites.</p>" +
        "<p>All of this lives in <b>Google Firebase</b> (Firebase Authentication and Cloud Firestore). The moms you block and the posts you save or hide are kept in a private list on your account that no other mom and no moderator can open in the app. A few settings, and any post or reply you haven’t sent yet, are kept only in your browser on this device; signing out clears unsent ones.</p>") +
      privacySection("👀", "What other moms see",
        "<p>Other moms see your <b>nickname</b> (or <b>\u201cAnonymous mom\u201d</b>), your posts, your replies and reaction counts. They <b>never</b> see your email address, and your profile is readable only by you.</p>" +
        "<p>If you turn on <b>Nearby</b>, other moms who turned it on in the same city also see your <b>nickname and city</b>. Never your exact location, and nothing about your posts. It is off unless you turn it on; turning it off, removing your city or signing out deletes that entry.</p>" +
        "<p>If you host a meetup or RSVP to one, signed-in moms see your <b>nickname</b> on it. We never link it to your anonymous posts.</p>") +
      privacySection("🫶", "Anonymous posts",
        "<p>When you post or reply anonymously, other moms see \u201cAnonymous mom\u201d instead of your name, and the post itself carries no account ID that links it to you.</p>" +
        "<p>We keep a separate, private record of which account wrote it. <b>Only " + name + " moderators can see it</b> \u2014 so they can act if a post is reported \u2014 and it lets you delete your own post. Anything you write in a post is visible to other moms, so leave out details that could identify you.</p>") +
      privacySection("💬", "Private messages",
        "<p>Private chat opens only when two moms have both said <b>hi</b>. A hi shows your nickname. If you ignore a hi, we don’t tell her.</p>" +
        "<p>In the app, <b>only the two of you</b> can read your chat. Moderators can’t open chats. If one of you <b>reports</b> a chat, moderators can read only the messages in that report (at most the latest 20, from both of you, with times), along with your account IDs and the nickname of the mom who was reported, until they close the report. The other mom isn’t told.</p>" +
        "<p>Messages are kept in Google Firebase. They are <b>not end-to-end encrypted</b>, so the few people who run " + name + "’s database could technically reach them there. Please don’t share your address, money details or passwords in a chat.</p>" +
        "<p>If you <b>block</b> a mom in chat, neither of you can send the other a message or a hi. We don’t tell her, but her messages will stop going through.</p>" +
        "<p>Messages can’t be edited or deleted in the app. Your hellos and chats stay if you leave Nearby, change city or sign out; signing out removes them from this device’s screen. When we delete your account, we delete your chats for the other mom too.</p>") +
      privacySection("🩺", "Not medical advice",
        "<p>Moms supporting moms \u2014 " + name + " is not a replacement for your doctor, midwife or therapist. Advice here comes from other moms\u2019 experience, not from professionals.</p>" +
        '<p><b>In an emergency, call your local emergency number now</b> (112 in India, 911 in the US and Canada, 999 in the UK). For support lines, see the <a href="#safety" id="privacy-safety">Safety centre &amp; crisis lines</a>.</p>') +
      privacySection("🤝", "Community rules",
        "<ul class=\"privacy-list\"><li>Be kind. No shaming, bullying or judging another mom\u2019s choices.</li>" +
        "<li>No ads, selling or spam.</li>" +
        "<li>No medical misinformation. Share your experience, and encourage moms to check with their doctor.</li>" +
        "<li>Respect privacy: don\u2019t share another person\u2019s photos or personal details.</li></ul>" +
        "<p>Moderators may remove posts or replies that break these rules, and may remove accounts that keep breaking them.</p>") +
      privacySection("🗑️", "Deleting your account and data",
        "<p>Sign in, tap <b>\u201cSend feedback\u201d</b> and write <b>\u201cDelete my account\u201d</b>. Because you are signed in, we know which account it is. We will delete your account and the data linked to it (profile, Nearby entry, your blocked, saved and hidden lists, posts, replies, reactions, meetups, RSVPs, hellos, private chats and feedback) <b>within 30 days</b>.</p>") +
      privacySection("🚫", "No ads, no selling",
        "<p>We don\u2019t show ads and we never sell your data.</p>") +
      privacySection("📝", "Changes to these terms",
        "<p>If we change these terms, we will update this page and the date below. Using " + name + " after a change means you accept the updated terms.</p>") +
      '<p class="footer-note" id="privacy-updated">Last updated: ' + PRIVACY_UPDATED + "</p>" +
      "</div>" };
  };

  V.me = function () {
    var p = store.profile;
    var authMethodLabel = signInLabel();
    var policy = [
      ["mutual", "Only moms I've said hi to", "Recommended · chat after a mutual hello"],
      ["verified", "Any signed-in mom", "Anyone signed in can send a chat request"],
      ["none", "No one for now", "Pause all new messages"]
    ].map(function (o) {
      return '<button class="radio-row" role="radio" aria-checked="' + (store.msgPolicy === o[0]) + '" data-act="policy" data-v="' + o[0] + '"><span class="grow"><b>' + o[1] + "</b><span>" + o[2] + '</span></span><span class="radio"></span></button>';
    }).join("");
    // Real mode: the Nearby switch lives on the Nearby tab, only a mutual hi opens a
    // chat (nothing to choose), and the demo stats are made-up numbers -- so hide all three.
    var real = isRealMode();
    return { tab: "me", html:
      '<div class="view"><header class="topbar"><h1>Me</h1></header>' +
      '<div class="card profile-card">' + avatar(p.nickname, D.me.hue, "xl") +
      "<h2>" + esc(p.nickname) + '</h2><span class="verified" id="me-signin-method">' + icon("shield") + "Signed in with " + authMethodLabel + "</span>" +
      '<div><button class="link nick-edit" data-act="edit-nick" id="me-edit-nick">' + icon("edit") + "Edit nickname</button></div>" +
      '<div class="chips">' + p.stages.map(function (s) { return '<span class="tag marigold">' + esc(s) + "</span>"; }).join("") + p.langs.map(function (s) { return '<span class="tag teal">' + esc(s) + "</span>"; }).join("") + "</div>" +
      (real ? "</div>" :
      '<div class="stats"><div><b>' + (2 + store.posts.length) + "</b><span>Questions</span></div><div><b>" + (7 + Object.keys(store.answers).reduce(function (n, k) { return n + store.answers[k].length; }, 0)) + "</b><span>Replies</span></div><div><b>" + (31 + Object.keys(store.reacted).length) + "</b><span>Hugs given</span></div></div></div>") +
      '<div class="settings-group"><h3>Privacy</h3><div class="card">' +
      '<div class="toggle-row"><div class="grow"><b>Post anonymously by default</b><span>Switch per post anytime</span></div>' + switchEl(p.anonByDefault, "toggle-anon-default", "Post anonymously by default", ' id="set-anon"') + "</div>" +
      '<div class="toggle-row" id="push-row"><div class="grow"><b>New post notifications</b><span>A ping when a mom posts something new · quiet 10pm\u20137am</span></div>' + switchEl(!!store.notifyNewPosts, "toggle-push", "New post notifications", ' id="set-push"') + "</div>" +
      '<div class="toggle-row" id="push-replies-row"><div class="grow"><b>Replies</b><span>When another mom replies to your post</span></div>' + switchEl(!!store.notifyReplies, "toggle-push", "Reply notifications", ' id="set-push-replies" data-field="notifyReplies"') + "</div>" +
      (real ? "" : '<div class="toggle-row"><div class="grow"><b>Show me to moms near me</b><span>Neighbourhood only · never exact location</span></div>' + switchEl(store.nearbyOn, "nearby-toggle", "Show me to moms near me", ' id="set-nearby"') + "</div>") + "</div></div>" +
      (real ? "" : '<div class="settings-group"><h3>Who can message me</h3><div class="card" role="radiogroup">' + policy + "</div></div>") +
      '<div class="settings-group"><h3>Safety</h3><div class="card">' +
      '<button class="link-row" data-act="blocked-list">' + icon("block") + '<span class="grow">Blocked moms</span><span class="tiny">' + (store.blocked.length + chatBlocks().length) + "</span>" + icon("chevron") + "</button>" +
      '<button class="link-row" data-act="guidelines">' + icon("book") + '<span class="grow">Community guidelines</span>' + icon("chevron") + "</button>" +
      (canModerate() ? '<a class="link-row" href="#mod" id="open-mod" style="text-decoration:none;color:inherit">' + icon("flag") + '<span class="grow">Moderation' + (isRealMode() ? "" : " (demo)") + '</span><span class="tiny">' + modReports().length + " open</span>" + icon("chevron") + "</a>" : "") +
      '<a class="link-row" href="#safety" style="text-decoration:none;color:inherit">' + icon("shield") + '<span class="grow">Safety centre & crisis lines</span>' + icon("chevron") + "</a></div></div>" +
      '<div class="settings-group"><h3>Account</h3><div class="card">' +
      '<button class="link-row" data-act="edit-city" id="me-city">' + icon("pin") + '<span class="grow">City</span><span class="tiny" id="me-city-value">' + (hasCity() ? esc(store.city) : "Not set · needed for meetups") + "</span>" + icon("chevron") + "</button>" +
      ((window.Backend && window.Backend.isReal) ? 
        (window.Backend.user ? '<div class="link-row uid-row"><span class="grow"><b>Your account ID</b><span class="tiny" id="my-uid">' + esc(window.Backend.user.uid) + '</span></span><button class="btn btn-ghost btn-sm" data-act="copy-uid" id="copy-uid">Copy</button></div>' : "") +
        '<button class="link-row" data-act="sign-out" id="sign-out">' + icon("reset") + '<span class="grow">Sign out</span>' + icon("chevron") + "</button></div></div>" :
        '<button class="link-row" data-act="reset" id="reset-demo">' + icon("reset") + '<span class="grow">Reset demo</span>' + icon("chevron") + "</button></div></div>") +
      (!isStandalone() ?
        '<div class="settings-group"><h3>App</h3><div class="card">' +
        '<button class="link-row" data-act="install-guide" id="me-install">' +
        '<span aria-hidden="true">📲</span>' +
        '<span class="grow"><b>Install ' + esc(BRAND.name) + ' app</b><small>Add to home screen for 1-tap access</small></span>' +
        '<span class="btn btn-primary btn-sm">Install</span>' +
        '</button></div></div>' :
        '<div class="settings-group"><h3>App</h3><div class="card">' +
        '<div class="link-row" style="cursor:default"><span aria-hidden="true">✓</span><span class="grow"><b>' + esc(BRAND.name) + ' is installed</b><small>Running as standalone app</small></span></div>' +
        '</div></div>') +
      '<div class="settings-group"><h3>Help us improve</h3><div class="card">' +
      '<button class="link-row" data-act="feedback" id="me-feedback"><span aria-hidden="true">💬</span><span class="grow">Send feedback</span><span class="tiny">Tell us what you think</span>' + icon("chevron") + "</button>" +
      '<a class="link-row" href="#privacy" id="me-privacy" style="text-decoration:none;color:inherit"><span aria-hidden="true">📄</span><span class="grow">Privacy &amp; Terms</span><span class="tiny">What we store, the rules</span>' + icon("chevron") + "</a></div></div>" +
      '<p class="footer-note">' + esc(BRAND.name) + (isRealMode() ? " · v0.1 · beta" : " prototype · v0.1 · all data is fictional") + "</p></div>" };
  };

  // ----------------------------------------------------------- moderation
  // Real mode: shown only to moderators (a /moderators/{uid} doc made by hand in the
  // Firebase console). Hiding the screen is cosmetic -- firestore.rules isModerator()
  // is what actually allows reading/deleting reports and deleting others' posts.
  // Demo mode: everyone is a pretend moderator over reports kept in localStorage.
  // Me page "Signed in with ...": on the live site from the real Firebase user's
  // provider, never from the demo store (which once said "phone" for Google moms).
  function signInLabel() {
    if (!liveOrLoading()) return (store.authMethod === "google" || store.verify.google) ? "Google" : "phone";
    var u = window.Backend && window.Backend.user;
    if (!u) return "\u2026";
    var ids = (u.providerData || []).map(function (d) { return d && d.providerId; });
    if (ids.indexOf("google.com") >= 0) return "Google";
    if (ids.indexOf("phone") >= 0 || u.phoneNumber) return "phone";
    return ids[0] ? String(ids[0]).replace(/\.com$/, "") : "Google";
  }
  function isRealMode() { return !!(window.Backend && window.Backend.isReal); }
  // 2026-11-29 deeplink-signedout: a real Firebase config is present (the site is
  // live), even before Backend.ready resolves. Until then isRealMode() is false and
  // the old code painted the demo home ("SunnyMom", 0 posts) to signed-out moms.
  function realConfigured() { var c = window.FIREBASE_CONFIG; return !!(c && c.apiKey); }
  function liveOrLoading() { return isRealMode() || realConfigured(); }
  var authKnown = false;
  // Treat as signed out: live site, no user, and either auth has answered or this
  // device has never held a member (store.memberUid) -- so a returning member
  // does not see the welcome screen flash while Firebase restores her session.
  function signedOut() {
    if (!realConfigured() || (window.Backend && window.Backend.user)) return false;
    return authKnown || !store.memberUid;
  }
  function canModerate() { return isRealMode() ? modState.isMod : true; }
  function modReports() { return isRealMode() ? modState.reports : (store.reports || []); }
  // undefined = still loading, null = gone. Reported posts outside the feed's latest
  // 100 are fetched once and cached for the session.
  function modPost(pid) {
    var p = post(pid);
    if (p) return p;
    if (!isRealMode()) return null;
    if (Object.prototype.hasOwnProperty.call(modState.postCache, pid)) return modState.postCache[pid];
    if (!modState.fetching[pid] && window.Backend.getPost) {
      modState.fetching[pid] = true;
      (pid.indexOf("meetup:") === 0 ? window.Backend.getMeetup(pid.slice(7)) : window.Backend.getPost(pid)).then(function (d) {
        modState.postCache[pid] = d;
        if (parseHash().name === "mod") rerender();
      }).catch(function (e) { console.error("MomSakhi: couldn't load reported post", e); modState.postCache[pid] = null; });
    }
    return undefined;
  }
  V.mod = function () {
    var head = '<div class="view"><header class="topbar"><h1>Moderation</h1><button class="icon-btn" data-act="back" aria-label="Back">' + icon("back") + "</button></header>";
    if (!canModerate()) return { tab: "me", html: head + emptyState("🔒", "Moderators only", "This page is for " + esc(BRAND.name) + " moderators.") + "</div>" };
    var list = modReports().map(function (r) {
      if (String(r.postId || "").indexOf("chat:") === 0) return modChat(r);
      var p = modPost(r.postId), mid = String(r.postId || "").indexOf("meetup:") === 0 ? r.postId.slice(7) : "";
      var title = p ? (p.title || "(no title)") : (p === null ? (mid ? "Meetup" : "Post") + " already removed or not found" : "Loading…");
      if (p && mid) p.body = "Meetup in " + p.city + ", at " + p.place + ". Hosted by " + p.host + ". " + p.desc;
      var body = p && p.body ? String(p.body) : "";
      if (body.length > 160) body = body.slice(0, 160) + "…";
      // A reported reply is only named by its id and read when shown, so no copy outlives it.
      var rp = r.replyId ? modPost(r.postId + "/replies/" + r.replyId) : null;
      var about = !r.replyId ? "" : '<p class="mod-body mod-reply"><b>Reported reply:</b> ' + (rp ? esc((rp.author || "Anonymous mom") + ": “" + String(rp.body || "").slice(0, 160) + "”") : rp === null ? "already deleted" : "Loading…") + "</p>";
      return '<article class="card mod-item" id="mod-' + esc(r.id) + '">' +
        '<div class="mod-meta"><span class="tag marigold">' + esc(r.reason || "Reported") + '</span><span class="tiny">' + esc(formatTime(r.createdAt)) + "</span></div>" +
        '<h3 class="mod-title">' + esc(title) + "</h3>" + (body ? '<p class="muted mod-body">' + esc(body) + "</p>" : "") + about +
        '<div class="mod-actions">' +
        (rp ? '<a class="btn btn-ghost btn-sm" href="#q/' + esc(r.postId) + '">Open post to delete the reply</a>' : "") +
        (mid ? '<button class="btn btn-danger btn-sm" data-act="mod-meet-remove" data-id="' + esc(mid) + '">Remove meetup</button>'
          : '<button class="btn btn-danger btn-sm" data-act="mod-remove" data-id="' + esc(r.id) + '" data-pid="' + esc(r.postId) + '">Remove post</button>') +
        '<button class="btn btn-ghost btn-sm" data-act="mod-keep" data-id="' + esc(r.id) + '">Keep (dismiss report)</button>' +
        "</div></article>";
    }).join("");
    // Feedback (real mode only): read-only, newest first. Rules let only moderators read it.
    var fb = isRealMode() ? (modState.feedback || []) : [];
    var fbList = fb.map(function (f) {
      return '<article class="card mod-item fb-item" id="fb-' + esc(f.id) + '">' +
        '<div class="mod-meta"><span class="tag teal">' + esc(feedbackKindLabel(f.kind)) + '</span><span class="tiny">' + esc(formatTime(f.createdAt)) + (f.contactOk ? " · OK to contact" : "") + "</span></div>" +
        '<p class="mod-body">' + esc(f.text) + "</p>" + (f.page ? '<p class="tiny">Sent from ' + esc(f.page) + "</p>" : "") + "</article>";
    }).join("");
    // Waitlist UI
    var wl = isRealMode() ? (modState.waitlist || []) : [];
    var wlList = wl.map(function(w) {
      return '<article class="card mod-item" id="wl-' + esc(w.uid) + '">' +
        '<div class="mod-meta"><span class="tiny">' + esc(formatTime(w.createdAt)) + "</span></div>" +
        '<h3 class="mod-title">' + esc(w.name) + (w.city ? ' <span class="muted" style="font-weight:400">(' + esc(w.city) + ')</span>' : '') + "</h3>" +
        (w.note ? '<p class="muted mod-body">' + esc(w.note) + "</p>" : "") +
        '<div class="mod-actions" style="margin-top:12px">' +
        '<button class="btn btn-ghost btn-sm" data-act="wl-copy-link">Copy invite link</button>' +
        '<button class="btn btn-ghost btn-sm" style="color:var(--danger)" data-act="wl-remove" data-uid="' + esc(w.uid) + '">Remove</button>' +
        "</div></article>";
    }).join("");
    var wlSection = isRealMode() ? '<div class="section-head" style="padding:0 18px;margin-top:24px"><h2>Waitlist</h2><span class="muted">' + wl.length + "</span></div>" +
      (wlList || emptyState("\u23f3", "No one on the waitlist", "Waitlist requests will show up here.")) : "";

    // Members UI
    var memIds = Object.keys(modState.members || {});
    var mems = memIds.map(function(uid) {
      var m = modState.members[uid];
      var p = modState.profiles[uid] || {};
      return { uid: uid, code: m.code, joinedAt: m.joinedAt, nickname: p.nickname || 'Unknown', city: p.city || '' };
    });
    mems.sort(function(a, b) { return (b.joinedAt || 0) - (a.joinedAt || 0); });
    var memList = mems.map(function(m) {
      return '<div class="card mod-item" style="padding:12px 16px;margin-bottom:8px"><div style="display:flex;justify-content:space-between;align-items:center">' +
        '<div><h3 style="margin:0;font-size:16px">' + esc(m.nickname) + '</h3><span class="tiny" style="color:var(--muted)">' + esc(m.city) + '</span></div>' +
        '<div style="text-align:right"><span class="tag teal" style="margin-bottom:4px;display:inline-block">' + esc(m.code || 'Mod') + '</span><br><span class="tiny">' + esc(fmtDay(m.joinedAt)) + '</span></div>' +
        '</div></div>';
    }).join("");
    var memSection = isRealMode() ? '<div class="section-head" style="padding:0 18px;margin-top:24px"><h2>Members</h2><span class="muted">' + mems.length + "</span></div>" +
      '<div style="padding:0 18px">' + (memList || emptyState("\ud83d\udc65", "No members yet", "Joined members will show up here.")) + '</div>' : "";

    var fbSection = isRealMode() ? '<div class="section-head" style="padding:0 18px;margin-top:24px"><h2>Feedback</h2><span class="muted">' + fb.length + "</span></div>" +
      (fbList || emptyState("\ud83d\udcac", "No feedback yet", "Notes from moms show up here, newest first.")) : "";
    return { tab: "me", html: head +
      '<p class="muted" style="padding:0 18px 6px;font-size:14px">' + (isRealMode() ? "Reported posts, newest first. Removing deletes the post, its replies and its reports for everyone." : "Demo mode: reports you make on this device show up here.") + "</p>" +
      (list || emptyState("\ud83c\udf3f", "No open reports", "All clear. Thank you for keeping " + esc(BRAND.name) + " kind.")) + wlSection + inviteSection() + memSection + fbSection + "</div>" };
  };
  // ---- Invite codes (moderators, real mode). Create / list / copy link / share /
  // disable / delete. Rules: only moderators can list or create (see /invites).
  function fmtDay(ms) { try { return new Date(ms).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }); } catch (e) { return ""; } }
  var INVITE_LABEL = { ok: "Active", used: "No seats left", expired: "Expired" };
  function inviteSection() {
    if (!isRealMode()) return "";
    var items = modState.invites || [], now = Date.now();
    var canShare = typeof navigator !== "undefined" && !!navigator.share;
    var rows = items.map(function (inv) {
      var st = inviteStatus(inv, now), c = esc(inv.code);
      return '<article class="card mod-item invite-item" id="inv-' + c + '">' +
        '<div class="mod-meta"><span class="tag ' + (st === "ok" ? "teal" : "marigold") + '">' + INVITE_LABEL[st] + '</span><span class="tiny">' +
        esc(inv.uses) + " / " + esc(inv.maxUses) + " used" + (inv.expiresAtMs ? " \u00b7 expires " + esc(fmtDay(inv.expiresAtMs)) : "") + "</span></div>" +
        '<h3 class="mod-title invite-code">' + c + "</h3>" + (inv.note ? '<p class="muted mod-body">' + esc(inv.note) + "</p>" : "") +
        '<div class="mod-actions">' +
        '<button class="btn btn-primary btn-sm" data-act="invite-copy" data-code="' + c + '">Copy invite link</button>' +
        (canShare ? '<button class="btn btn-ghost btn-sm" data-act="invite-share" data-code="' + c + '">Share</button>' : "") +
        (st === "ok" ? '<button class="btn btn-ghost btn-sm" data-act="invite-disable" data-code="' + c + '" data-uses="' + esc(inv.uses) + '">Disable</button>' : "") +
        '<button class="btn btn-ghost btn-sm" data-act="invite-delete" data-code="' + c + '">Delete</button>' +
        "</div></article>";
    }).join("");
    // 2026-10-14 open beta: kept for existing codes/links, but optional.
    return '<div class="section-head" style="padding:0 18px" id="invites-head"><h2>Invite codes <span class="tiny" id="invites-optional">not required (open beta)</span></h2><span class="muted">' + items.length + "</span></div>" +
      '<div class="card invite-form" id="invite-form">' +
      '<p class="muted" style="margin:0 0 10px;font-size:14px">' + esc(BRAND.name) + " is in open beta: any mom who signs in with Google can join, so codes are optional. A code link is still a handy way to share the site.</p>" +
      '<div class="invite-form-row"><div class="field"><label for="inv-max">Seats</label><input class="input" id="inv-max" type="number" min="1" max="' + INVITE_MAX_SEATS + '" value="1" inputmode="numeric"></div>' +
      '<div class="field"><label for="inv-exp">Expires <span class="tiny">(optional)</span></label><input class="input" id="inv-exp" type="date"></div></div>' +
      '<div class="field"><label for="inv-note">Note <span class="tiny">(optional, only moderators see it)</span></label><input class="input" id="inv-note" maxlength="' + INVITE_NOTE_MAX + '" placeholder="for Priya" autocomplete="off"></div>' +
      '<button class="btn btn-primary btn-block" data-act="invite-create" id="inv-create">Create invite code</button></div>' +
      (rows || emptyState("\ud83d\udc8c", "No invite codes yet", "Create one above, then copy the link and send it to a mom you know."));
  }
  // "YYYY-MM-DD" -> end of that local day in ms; null if empty; false if invalid/past.
  function parseExpiry(v, nowMs) {
    if (!v) return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
    if (!m) return false;
    var t = new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59).getTime();
    return t > nowMs ? t : false;
  }
  function createInviteFromForm(btn) {
    var B = window.Backend;
    if (!B || !B.user || !modState.isMod || !B.createInvite) return;
    var n = parseInt(($("#inv-max") || {}).value, 10);
    if (!(n >= 1 && n <= INVITE_MAX_SEATS)) { toast("Seats must be between 1 and " + INVITE_MAX_SEATS); return; }
    var note = String(($("#inv-note") || {}).value || "").replace(/\s+/g, " ").trim().slice(0, INVITE_NOTE_MAX);
    var exp = parseExpiry(($("#inv-exp") || {}).value, Date.now());
    if (exp === false) { toast("Pick an expiry date in the future (or leave it empty)"); return; }
    var code = newInviteCode();
    busy(btn);
    B.createInvite(B.user.uid, code, n, note, exp).then(function () {
      btn.disabled = false;
      toast("Invite code created \u00b7 " + code);
    }).catch(failToast("create the code", btn));
  }
  function copyInvite(code) {
    var url = inviteLink(code);
    var ask = function () { window.prompt("Copy this invite link:", url); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(function () { toast("Invite link copied \u2713"); }, ask);
    else ask();
  }

  // --------------------------------------------------------------- router
  var TABS = [
    { id: "home", href: "#home", label: "Home", icon: "home" },
    { id: "nearby", href: "#nearby", label: "Nearby", icon: "pin" },
    { id: "ask", href: "#ask", label: "Ask", icon: "plus", fab: true },
    { id: "meetups", href: "#meetups", label: "Meetups", icon: "calendar" },
    { id: "me", href: "#me", label: "Me", icon: "user" }
  ];
  function parseHash() {
    var h = (location.hash || "").replace(/^#\/?/, "");
    if (!h) return { name: store.onboarded ? "home" : "welcome", arg: null };
    if (h.indexOf("onboard/") === 0) return { name: h, arg: null };
    var i = h.indexOf("/");
    return i < 0 ? { name: h, arg: null } : { name: h.slice(0, i), arg: decodeURIComponent(h.slice(i + 1)) };
  }
  var lastRoute = "";
  // 2026-10-14 SEO: index.html ships a static "About MomSakhi" section inside
  // #screen so crawlers get real text without running JS. Lift it out now (the
  // first render() would wipe it) and re-attach it under the welcome view, so a
  // crawler that renders JS and a mom on the welcome screen both see it.
  var aboutNode = (typeof document !== "undefined" && document.getElementById) ? document.getElementById("about-momsakhi") : null;
  if (aboutNode && aboutNode.parentNode) aboutNode.parentNode.removeChild(aboutNode);
  var FEEDBACK_FOOT_TABS = ["home", "nearby", "meetups"];
  // While the beta gate is on, only these routes render as themselves.
  var GATE_OPEN = ["invite", "privacy", "safety"];
  var homeY = 0;  // how far down the feed she was when she opened a post
  function render(keepScroll) {
    var r = parseHash();
    var gated = gateOn();
    if (gated && GATE_OPEN.indexOf(r.name) < 0) r = { name: "invite", arg: null };
    else if (!gated && r.name === "invite") r = { name: store.onboarded ? "home" : ((isRealMode() && window.Backend.user) ? "onboard/city" : "welcome"), arg: null };
    else if (!gated && r.name === "welcome" && isRealMode() && window.Backend && window.Backend.user) {
      r = { name: store.onboarded ? "home" : "onboard/city", arg: null };
      if (location.hash === "#welcome" || !location.hash) {
        try { history.replaceState(null, "", "#" + r.name); } catch (_) { location.hash = "#" + r.name; }
      }
    }
    if (signedOut() && r.name !== "welcome" && GATE_OPEN.indexOf(r.name) < 0) {
      if (r.name === "q") {
        rememberReturn("#q/" + encodeURIComponent(r.arg || ""));
        r = { name: "qteaser", arg: r.arg };
      } else {
        r = { name: "welcome", arg: null };
      }
    }
    if (r.name !== "q") opened = null;
    keepDrafts();
    var view = V[r.name] || V.home;
    var out = view(r.arg);
    var screen = $("#screen");
    var y = screen.scrollTop;
    screen.innerHTML = out.html;
    drawOut();
    if (aboutNode && r.name === "welcome") { var wv = screen.querySelector(".welcome"); if (wv) wv.appendChild(aboutNode); }
    // "💬 Send feedback" sits at the end of the main tab screens (Me has its own row).
    if (FEEDBACK_FOOT_TABS.indexOf(out.tab) >= 0) { var fv = screen.querySelector(".view"); if (fv) fv.insertAdjacentHTML("beforeend", feedbackFoot()); }
    var routeKey = r.name + "/" + (r.arg || "");
    if (lastRoute === "home/" && routeKey !== lastRoute) homeY = y;
    if (keepScroll && routeKey === lastRoute) {
      screen.scrollTop = y;
      var v = screen.querySelector(".view"); if (v) v.style.animation = "none";
    } else screen.scrollTop = routeKey === "home/" && String(lastRoute).indexOf("q/") === 0 ? homeY : 0;  // back from a post
    lastRoute = routeKey;
    var tabbar = $("#tabbar");
    var dtLogo = $("#dt-logo");
    if (dtLogo) dtLogo.innerHTML = logoMark() + '<span class="logo-word" style="font-size:22px">' + esc(BRAND.name) + '</span>';
    var isPreAuth = out.tab === null || ["onboard/city", "onboard/about", "onboard/verify"].indexOf(r.name) >= 0 || r.name === "welcome";
    // The centred "onboarding-mode" layout is for welcome + onboarding steps ONLY.
    // Other tab-less views (#q/<id>, #chat/<id>, #chats) used to inherit it, which on
    // laptop widths laid the post, replies and reply box out side-by-side in one row
    // (found in the 2026-10-09 two-user emulator test).
    var isOnboarding = r.name === "welcome" || r.name.indexOf("onboard/") === 0 || r.name === "invite";
    var app = $("#app");
    if (app) app.classList.toggle("onboarding-mode", isOnboarding);
    document.body.setAttribute("data-view", r.name);

    // Tab bar: always hidden on welcome/onboarding. On tab-less detail pages
    // (#q/<id> post, #chat/<id>) it is NOT [hidden]; instead the "detail-nav" class
    // hides it on phones (bottom bar would crowd the reply/chat box) and styles.css
    // shows it again >= 900px, so laptops keep the top menu next to the ← button.
    // #chats keeps its old behaviour (bar visible everywhere).
    // #privacy opened from the welcome screen (not joined yet) hides it entirely,
    // so a visitor reading the terms isn't offered app tabs she can't use yet.
    var isDetail = !isOnboarding && out.tab === null && r.name !== "chats";
    tabbar.hidden = isOnboarding || (r.name === "privacy" && !store.onboarded);
    if (gated) tabbar.hidden = true;  // no app tabs for a mom who hasn't joined yet
    tabbar.classList.toggle("detail-nav", isDetail);
    var tabLinks = $("#tab-links") || tabbar;
    tabLinks.innerHTML = TABS.map(function (t) {
      var cur = out.tab === t.id ? ' aria-current="page"' : "";
      var ic = t.fab ? '<span class="ask-fab">' + icon(t.icon) + "</span>" : icon(t.icon);
      return '<a class="tab" href="' + t.href + '"' + cur + ' id="tab-' + t.id + '">' + ic + "<span>" + t.label + "</span></a>";
    }).join("");
    document.title = BRAND.name + " — " + BRAND.tagline;
    
    var rightRail = $("#right-rail");
    if (rightRail) {
      if (isPreAuth) {
        rightRail.hidden = true;
      } else {
        rightRail.hidden = false;
        rightRail.innerHTML = '<div class="rr-section"><h3>Your Circles</h3>' + 
          D.circles.slice(0, 3).map(function(c) { return '<a class="rr-link" href="#circle/' + c.id + '">' + c.emoji + ' ' + esc(c.name) + '</a>'; }).join('') + 
          '</div>' +
          '<div class="rr-section"><h3>Upcoming Meetups</h3>' + 
          (!hasCity() ? '<a class="rr-link" href="#meetups">📍 Add your city to see meetups</a>'
            : liveOrLoading() ? '<a class="rr-link" href="#meetups">🗓️ See meetups in ' + esc(store.city) + "</a>"
            : D.events.slice(0, 2).map(function(e) { return '<a class="rr-link" href="#meetups">🗓️ ' + esc(e.title) + '</a>'; }).join('')) + 
          '</div>' +
          '<div class="rr-section"><h3>Kindness Guidelines</h3><p class="tiny">Supportive reactions only — no downvotes, no shaming. A safe space for moms.</p></div>' +
          '<div class="rr-section"><a href="#safety" class="rr-link" style="color:var(--plum);font-weight:600">🤍 Need help now?</a></div>';
      }
    }

    if (out.after) out.after();
  }
  // 2026-11-24 invite-return: a mom invited to one thread (#q/<id>) who has to
  // sign in / onboard first lands on that thread afterwards, not on #home. Only a
  // plausible #q/<id> hash is ever stored (never a URL), in sessionStorage AND
  // localStorage (a sign-in redirect reloads the page), and it expires after 24h.
  var RETURN_KEY = "momsakhi_return_to", RETURN_TTL = 24 * 3600 * 1000;
  function validReturn(h) { return typeof h === "string" && /^#q\/[A-Za-z0-9_-]{6,40}$/.test(h); }
  function rememberReturn(h) {
    if (!validReturn(h)) return;
    var v = JSON.stringify({ h: h, t: Date.now() });
    try { sessionStorage.setItem(RETURN_KEY, v); } catch (_) {}
    try { localStorage.setItem(RETURN_KEY, v); } catch (_) {}
  }
  function peekReturn() {
    var stores = [function () { return sessionStorage; }, function () { return localStorage; }];
    for (var i = 0; i < stores.length; i++) {
      try {
        var o = JSON.parse(stores[i]().getItem(RETURN_KEY) || "null");
        if (o && validReturn(o.h) && Date.now() - o.t < RETURN_TTL && o.t <= Date.now() + 60000) return o.h;
      } catch (_) {}
    }
    return "";
  }
  function clearReturn() {
    try { sessionStorage.removeItem(RETURN_KEY); } catch (_) {}
    try { localStorage.removeItem(RETURN_KEY); } catch (_) {}
  }
  // Final landing after sign-in / onboarding: the remembered thread, else home.
  function goHome() { var t = peekReturn(); clearReturn(); go(t || "#home"); }

  function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }

  // ---------------------------------------------------------- sheet/toast
  var toastTimer;
  function toast(msg) {
    var t = $("#toast");
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
  }
  // Every real-mode Firebase call ends in .catch(failToast(...)): the mom sees what
  // failed (e.g. "Couldn't post yet (permission-denied)") and the console keeps the
  // full error for debugging. `btn` (optional) is re-enabled so she can retry.
  function errCode(e) { return String((e && (e.code || e.message)) || "error").replace(/^(firestore|auth)\//, ""); }
  function failToast(what, btn) {
    return function (e) {
      console.error("MomSakhi: couldn't " + what, e);
      if (btn) btn.disabled = false;
      toast("Couldn't " + what + " yet (" + errCode(e) + "). Please try again.");
    };
  }
  function busy(btn) { if (btn && btn.tagName === "BUTTON") btn.disabled = true; return btn; }
  function openSheet(html) {
    var s = $("#sheet"), b = $("#sheet-backdrop");
    s.innerHTML = html; s.hidden = false; b.hidden = false;
    var first = s.querySelector("button"); if (first) first.focus();
  }
  function closeSheet() { $("#sheet").hidden = true; $("#sheet-backdrop").hidden = true; }

  // ------------------------------------------------------------- feedback
  // "💬 Send feedback" (footer of the main tabs + a row on Me). Signed-in real mode
  // writes /feedback (write-only for moms; only moderators can read it -- see
  // firestore.rules). Signed out / demo: there's no safe inbox to mail, so we
  // just say "Sign in to send feedback". The draft survives closing the sheet and
  // a failed send, so she never loses what she wrote.
  var FEEDBACK_MAX = 1000;
  var FEEDBACK_KINDS = [["idea", "Idea"], ["bug", "Bug"], ["unsafe", "Something felt unsafe"], ["other", "Other"]];
  function freshFeedback() { return { text: "", kind: null, contactOk: false, sending: false }; }
  var fbDraft = freshFeedback();
  // Signed out: nothing she typed but didn't send may show for the next mom on this phone.
  // mine: the session ended by itself. Her drafts wait in her store, unseen, for her to sign
  // in again; anyone else signing in wipes them (claimStore). Which anonymous posts are hers
  // doesn't wait there: her account knows (checkingAnon). If another tab signed her out, her
  // store is gone from the phone, and this tab must not put its old copy back.
  function dropDrafts(mine) {
    if (mine) {
      var there = store;
      try { there = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { /* storage is off: only this tab has it */ }
      if (there.memberUid !== store.memberUid) { store = freshStore(); mine = false; }
      else {
        store.myAnon = {};
        if (!Object.keys(store.drafts || {}).length) store.drafts = there.drafts || {};  // written in another tab
      }
    }
    var left = tries().filter(function (t) { return !t.anon && (mine || !t.ok); }), d = store.drafts || {}, replies = d.replies || {};
    keepTries(left);
    if (!mine) store.drafts = {};
    // A waiting draft keeps its try's id only while that try is kept.
    else [d.ask].concat(Object.keys(replies).map(function (p) { return replies[p]; })).forEach(function (x) {
      if (x && !byId(left, x.id)) x.id = x.sig = null;
    });
    if (mine || Object.keys(d).length) save();
    askDraft = Object.assign(freshAsk(), store.drafts && store.drafts.ask); meetDraft = {};
    replyDraft = { pid: null, text: "", anon: null, nudge: null };
    draftSig = JSON.stringify(store.drafts || {});
    fbDraft = freshFeedback();
    sending = {}; wentOut = [];
    closeSheet(); $("#sheet").innerHTML = "";
  }
  function feedbackKindLabel(k) { for (var i = 0; i < FEEDBACK_KINDS.length; i++) if (FEEDBACK_KINDS[i][0] === k) return FEEDBACK_KINDS[i][1]; return "Feedback"; }
  function feedbackFoot() {
    return '<div class="feedback-foot"><button class="feedback-link" data-act="feedback" id="feedback-open">💬 Send feedback</button>' +
      '<a class="feedback-link" href="#privacy" id="privacy-foot">📄 Privacy &amp; Terms</a></div>';
  }
  function feedbackSheetHtml() {
    var kinds = FEEDBACK_KINDS.map(function (k) {
      return '<button class="chip" data-act="fb-kind" data-v="' + k[0] + '" aria-pressed="' + (fbDraft.kind === k[0]) + '">' + icon("check", "check") + esc(k[1]) + "</button>";
    }).join("");
    var canSend = !!fbDraft.text.trim() && !fbDraft.sending;
    return '<div class="fb-sheet" id="fb-sheet"><h3>Send feedback</h3>' +
      '<p class="tiny">What do you think of ' + esc(BRAND.name) + '? Only the ' + esc(BRAND.name) + ' team reads these notes.</p>' +
      '<div class="field"><label for="fb-text">Your feedback</label>' +
      '<textarea class="input" id="fb-text" data-input="fb-text" maxlength="' + FEEDBACK_MAX + '" rows="4" placeholder="What did you like? What was confusing or missing?">' + esc(fbDraft.text) + "</textarea>" +
      '<p class="hint" id="fb-count">' + fbDraft.text.length + " / " + FEEDBACK_MAX + "</p></div>" +
      '<div class="field"><span class="label">What kind? <span class="tiny">(optional)</span></span><div class="chips">' + kinds + "</div></div>" +
      '<div class="toggle-row"><div class="grow"><b>OK to contact me</b><span>We may reach out about this note</span></div>' + switchEl(fbDraft.contactOk, "fb-contact", "OK to contact me", ' id="fb-contact"') + "</div>" +
      '<div class="fb-actions"><button class="btn btn-ghost" data-act="sheet-close" id="fb-cancel">Cancel</button>' +
      '<button class="btn btn-primary" data-act="fb-send" id="fb-send"' + (canSend ? "" : " disabled") + ">" + (fbDraft.sending ? "Sending…" : "Send") + "</button></div></div>";
  }
  function openFeedback() {
    var B = window.Backend;
    if (!isRealMode() || !B.user || !B.addFeedback) { toast("Sign in to send feedback"); return; }
    openSheet(feedbackSheetHtml());
    var t = $("#fb-text"); if (t) t.focus();
  }
  function sendFeedback(el) {
    var B = window.Backend;
    if (fbDraft.sending) return; // debounce double submits
    if (!isRealMode() || !B.user) { toast("Sign in to send feedback"); return; }
    var txt = fbDraft.text.trim().slice(0, FEEDBACK_MAX);
    if (!txt) { toast("Write a few words first 💛"); return; }
    fbDraft.sending = true; busy(el); el.textContent = "Sending…";
    var ua = (window.navigator && navigator.userAgent ? String(navigator.userAgent) : "").slice(0, 150);
    B.addFeedback(B.user.uid, txt, fbDraft.kind, fbDraft.contactOk, location.hash || "#home", ua).then(function () {
      fbDraft = freshFeedback(); closeSheet(); toast("Thank you 💛 We read every note.");
    }).catch(function (e) {
      fbDraft.sending = false; el.textContent = "Send"; // text kept for a retry
      failToast("send your feedback", el)(e);
    });
  }
  function reportSheet(opts) {
    var sheetEl = document.getElementById("sheet");
    if (sheetEl) { if (opts.postId) sheetEl.setAttribute("data-pid", opts.postId); else sheetEl.removeAttribute("data-pid"); }
    // opts: {title, subject, author, postId, momId}
    var items = '<button class="sheet-item" data-act="report-start" data-label="' + esc(opts.subject) + '">' + icon("flag") + "<span>Report " + esc(opts.subject) + "<small>Unkind, unsafe, spam or not from a mom</small></span></button>";
    if (opts.postId) items += '<button class="sheet-item" data-act="hide-post" data-id="' + opts.postId + '">' + icon("eyeoff") + "<span>Hide this post<small>You won't see it again</small></span></button>";
    if (opts.author || opts.momId) items += '<button class="sheet-item danger" data-act="block" data-who="' + esc(opts.momId || opts.author) + '" data-name="' + esc(opts.name || opts.author) + '">' + icon("block") + "<span>Block " + esc(opts.name || opts.author) + "<small>" + blockNote() + "</small></span></button>";
    items += '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button>";
    openSheet("<h3>" + esc(opts.title) + '</h3><p class="muted">Reports are anonymous. Our moderators review every one within 24 hours.</p><div class="sheet-list">' + items + "</div>");
  }

  // ------------------------------------------------------------- auth (demo)
  /* signInWithGoogle: Demo stub simulating Google OAuth account selection.
   *
   * In production with Firebase Auth, replace this demo stub with:
   *   import { getAuth, signInWithPopup, GoogleAuthProvider } from "firebase/auth";
   *   const auth = getAuth();
   *   const provider = new GoogleAuthProvider();
   *   provider.addScope("profile");
   *   provider.addScope("email");
   *   try {
   *     const result = await signInWithPopup(auth, provider);
   *     const user = result.user; // user.displayName, user.email, user.photoURL
   *     // Sync user profile to Firestore / store
   *   } catch (error) {
   *     console.error("Google sign-in failed:", error);
   *   }
   *
   * Requirements for production:
   *   1. A configured Firebase project with Google sign-in provider enabled in Firebase Console.
   *   2. OAuth 2.0 Web Client ID registered in Google Cloud Console with authorized redirect URIs.
   *   3. Firebase SDK scripts / bundle (firebase/app, firebase/auth) initialized with project config.
   * No API keys or external Firebase scripts are loaded in this static prototype.
   */
  // Shared by the popup path and the redirect path (getRedirectResult on load).
  function afterGoogleSignIn(u) {
    claimStore(u);
    store.authMethod = "google";
    store.verify.google = true;
    var firstName = u.displayName ? (u.displayName.split(" ")[0] || u.displayName) : "Mom";
    store.profile.nickname = store.profile.nickname || firstName;
    store.profile.fullName = u.displayName || "";
    store.profile.email = u.email || "";
    store.onboarded = true;
    save();
    // Navigate straight to MomSakhi home page immediately with zero delay
    go(peekReturn() || "#home");
    // 2026-10-14 open beta: accessFor() always resolves true, so she goes
    // straight to onboarding (new mom) or home (has a profile).
    return accessFor(u).then(function (ok) {
      if (!ok) { go("#invite"); return; }
      return routeByProfile(u);
    });
  }
  // Existing profile -> home; none yet -> onboarding. Used after sign-in and
  // right after a successful invite redemption.
  function routeByProfile(u) {
    return window.Backend.getProfile(u.uid).then(function(p) {
      if (p) {
        applyProfile(p);
        store.onboarded = true;
        save();
        var at = parseHash().name;
        if (at === "welcome" || !at) {
          goHome();
        } else {
          render(true);
        }
      } else {
        if (!store.profile.city) {
          toast("Signed in ✓");
          go("#onboard/city");
        } else {
          store.onboarded = true;
          save();
          goHome();
        }
      }
    }).catch(function (e) {
      failToast("load your profile", null)(e);
      var at = parseHash().name;
      if (at === "welcome" || !at) {
        goHome();
      }
    });
  }
  // One membership check per signed-in uid (memoised; onAuth and the popup path
  // share it). Moderators count as members. A failed check is "error" and is not
  // memoised, so the next call retries.
  //
  // 2026-10-14 OPEN BETA: the invite gate is removed. firestore.rules isMember()
  // is now just `request.auth != null`, so every Google-signed-in mom is a member
  // and this resolves true at once -- no /members read, no "Checking your
  // invite..." screen, no invite form. A leftover ?invite= code from an old link
  // is simply forgotten (never redeemed, never an error). The invite machinery
  // below (redeemInvite, V.invite, Moderation > Invite codes) stays as optional
  // legacy so existing links/data never throw.
  function accessFor(u) {
    if (access.uid === u.uid && access.promise) return access.promise;
    access = freshAccess();
    access.uid = u.uid; access.status = "member"; access.autoTried = true;
    store.memberUid = u.uid; save(); clearPendingInvite();
    access.promise = Promise.resolve(true);
    return access.promise;
  }
  // The invite screen's Join button (and the one-time auto-submit for a link).
  // Reads the code first so the mom gets a precise reason (no such code / used
  // up / expired); the batch itself is checked again by the rules.
  function redeemInvite(raw) {
    var B = window.Backend, u = B && B.user;
    if (!u || access.busy || access.uid !== u.uid) return;
    var code = normalizeInviteCode(raw);
    access.code = String(raw || "").trim().toUpperCase().slice(0, 24);
    if (!code) { access.error = INVITE_ERR.format; rerender(); return; }
    access.code = code; access.error = ""; access.busy = true;
    if (code !== pendingInvite()) setPendingInvite(code, "typed");
    rerender();
    function reason(inv) { var st = inviteStatus(inv, Date.now()); return st === "ok" ? null : st; }
    B.getInvite(code).then(function (inv) {
      var why = reason(inv);
      if (why) throw { inviteStatus: why };
      return B.redeemInvite(u.uid, code).catch(function (e) {
        // Lost a race for the last seat (or it expired meanwhile): say which.
        return B.getInvite(code).then(function (again) { var w2 = reason(again); throw w2 ? { inviteStatus: w2 } : e; }, function () { throw e; });
      });
    }).then(function () {
      if (B.user !== u) return;
      access.busy = false; access.status = "member"; access.error = "";
      store.memberUid = u.uid; save(); clearPendingInvite();
      syncPosts(); syncReplies(); syncMarks(); syncNearby();
      toast("You\u2019re in! Welcome to " + BRAND.name + " \ud83d\udc9b");
      return routeByProfile(u);
    }).catch(function (e) {
      access.busy = false;
      if (e && e.inviteStatus) access.error = INVITE_ERR[e.inviteStatus];
      else { console.error("MomSakhi: couldn't redeem invite", e); access.error = "Couldn\u2019t use this code yet (" + errCode(e) + "). Please try again."; }
      if (gateOn()) render(true);
    });
  }
  function autoRedeem() {
    var code = pendingInvite();
    if (!code || access.autoTried || access.status !== "none") return;
    access.autoTried = true;
    redeemInvite(code);
  }
  // One place for every Google sign-in failure (popup path + redirect path).
  // Webview refusals get the in-app-browser card; everything else gets a kind,
  // specific message as a toast AND a card that stays put (showSignInFailed).
  function handleSignInError(e, btn) {
    try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
    store.onboarded = false;
    save();
    go("#welcome");
    if (btn) {
      btn.disabled = false;
      btn.style.pointerEvents = "";
      btn.style.opacity = "";
    }
    if (!e) return;
    if (isWebviewAuthError(e)) { console.warn("MomSakhi: sign-in blocked in this browser", e); showSignInBlocked(); return; }
    showSignInFailed(e, btn);
  }
  var pendingSignInHandler = null;

  function signInWithGoogle(account, btn) {
    if (realConfigured() && !isRealMode()) {
      // Firebase still loading: wait for it and carry on, instead of dropping the tap
      // (the app's native sign-in needs no user activation; in a browser the popup may
      // then be blocked, which handleSignInError explains).
      toast("One moment\u2026 MomSakhi is still loading");
      var rdy = window.Backend && window.Backend.ready;
      if (rdy && !signInWithGoogle._waiting) {
        signInWithGoogle._waiting = true;
        rdy.then(function () {
          signInWithGoogle._waiting = false;
          if (isRealMode()) signInWithGoogle(account, btn);
          else handleSignInError(new Error("Couldn\u2019t reach MomSakhi. Check your internet and try again."), btn);
        });
      }
      return;
    }
    if (window.Backend && window.Backend.isReal) {
      // 2026-10-27: Do NOT set btn.disabled = true here! Setting disabled destroys
      // the transient user activation in Chrome and Safari, immediately triggering
      // auth/popup-blocked and forcing a cross-origin redirect fallback that fails
      // under 3rd-party cookie blocking. Pointer-events prevents double-clicks cleanly.
      if (btn) {
        btn.style.pointerEvents = "none";
        btn.style.opacity = "0.75";
      }
      try { sessionStorage.setItem("momsakhi_signing_in", "1"); } catch (_) {}

      var checkFocus = function() {
        if (sessionStorage.getItem("momsakhi_signing_in")) {
          store.onboarded = true;
          save();
          go(peekReturn() || "#home");
        }
      };
      window.addEventListener("focus", checkFocus);
      window.addEventListener("visibilitychange", checkFocus);
      
      var isResolved = false;
      // i_63eb2b: in the Android app the native account picker (plus its fallbacks,
      // add-account and 2-step screens) can take far longer than 15 s; the timer used
      // to fire mid-picker ("Sign-in timed out"). In-app it now starts only after the
      // picker returns a token, covering just the Firebase step.
      var safetyTimeout = null;
      var armTimeout = function() { if (!isResolved && safetyTimeout === null) safetyTimeout = setTimeout(onTimeout, 15000); };
      var onTimeout = function() {
        if (isResolved) return;
        isResolved = true;
        pendingSignInHandler = null;
        if (window.Backend.user) {
          afterGoogleSignIn(window.Backend.user);
        } else {
          handleSignInError(new Error("Sign-in timed out. Please try again."), btn);
        }
      };
      if (!window.Backend.inApp) armTimeout();

      pendingSignInHandler = function(u) {
        if (isResolved) return;
        isResolved = true;
        clearTimeout(safetyTimeout);
        pendingSignInHandler = null;
        try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
        afterGoogleSignIn(u);
      };

      window.Backend.signInWithGoogle(armTimeout).then(function(result) {
         if (isResolved) return;
         isResolved = true;
         clearTimeout(safetyTimeout);
         pendingSignInHandler = null;
         if (!result || result.redirecting || !result.user) {
           if (btn) {
             btn.style.pointerEvents = "";
             btn.style.opacity = "";
           }
           return;
         }
         try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
         return afterGoogleSignIn(result.user);
      }).catch(function(e) {
         if (isResolved) return;
         isResolved = true;
         clearTimeout(safetyTimeout);
         pendingSignInHandler = null;
         handleSignInError(e, btn); 
      });
      return;
    }
    if (!account) {
      openGoogleChooser();
      return;
    }
    store.authMethod = "google";
    store.verify.google = true;
    var firstName = account.name ? (account.name.split(" ")[0] || account.name) : "Priya";
    store.profile.nickname = firstName;
    store.profile.fullName = account.name || "Priya Sharma";
    store.profile.email = account.email || "priya.sharma@gmail.com";
    save();
    toast("Signed in as " + store.profile.fullName + " ✓");
    go("#onboard/city");
  }

  function openGoogleChooser() {
    var accounts = [
      { name: "Priya Sharma", email: "priya.sharma@gmail.com", initial: "P", color: "#6366F1" },
      { name: "Ananya Iyer", email: "ananya.iyer@gmail.com", initial: "A", color: "#0D9488" }
    ];
    var accHtml = accounts.map(function (a) {
      return '<button class="sheet-item gc-account-item" data-act="pick-google-account" data-name="' + esc(a.name) + '" data-email="' + esc(a.email) + '">' +
        '<span class="avatar sm" style="background:' + a.color + ';color:#fff">' + a.initial + '</span>' +
        '<span class="grow"><b>' + esc(a.name) + '</b><small>' + esc(a.email) + '</small></span></button>';
    }).join("");
    accHtml += '<button class="sheet-item gc-account-item" data-act="pick-google-another">' +
      '<span class="avatar sm" style="background:#F1F5F9;color:#475569">' + icon("user") + '</span>' +
      '<span class="grow"><b>Use another account</b></span></button>';

    var html = '<div class="google-chooser">' +
      '<div class="gc-header">' + googleIcon(28) +
      '<h3>Choose an account</h3><p class="muted">to continue to ' + esc(BRAND.name) + '</p></div>' +
      '<div class="sheet-list gc-accounts">' + accHtml + '</div>' +
      '<p class="tiny muted gc-disclaimer">To continue, Google will share your name, email address, and language preference with ' + esc(BRAND.name) + '.</p>' +
      '<button class="btn btn-ghost btn-block btn-sm" data-act="sheet-close" style="margin-top:10px">Cancel</button>' +
      '</div>';
    openSheet(html);
  }
  window.signInWithGoogle = signInWithGoogle;

  // --------------------------------------------------------------- events
  function rerender() { render(true); }
  function onClick(e) {
    var hrefEl = e.target.closest("[data-href]");
    var el = e.target.closest("[data-act]");
    if (!el && hrefEl && !e.target.closest("a,button")) { go(hrefEl.getAttribute("data-href")); return; }
    if (!el) return;
    var act = el.getAttribute("data-act"), id = el.getAttribute("data-id");
    switch (act) {
      case "go": go(el.getAttribute("data-to")); break;
      case "back": if (history.length > 1) history.back(); else go(store.onboarded ? "#home" : "#welcome"); break;
      case "google-signin": {
        // A fresh try: drop the last failure card right away (no re-render, so the
        // popup still opens inside this same tap -- browsers block it otherwise).
        if (signInError) { signInError = ""; var sec = $("#signin-error"); if (sec) sec.remove(); }
        signInWithGoogle(undefined, el); break;
      }
      case "copy-app-link": {
        var appUrl = appLink(location) + threadHash();
        var copied = function () { toast("Link copied ✓ Paste it in Chrome or Safari"); };
        var selectCopy = function () {
          var inp = $("#iab-link"), okCopy = false;
          if (inp) { inp.focus(); inp.select(); try { inp.setSelectionRange(0, appUrl.length); } catch (err) { /* ignore */ } }
          try { okCopy = document.execCommand("copy"); } catch (err) { /* ignore */ }
          if (okCopy) copied(); else toast("Press and hold the link above to copy it");
        };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(appUrl).then(copied, selectCopy);
        else selectCopy();
        break;
      }
      case "install-dismiss": installHintLive = false; var ih = $("#install-hint"); if (ih) ih.remove(); break;
      case "install-app": {
        var pr = installPrompt; installPrompt = null; installHintLive = false;
        var ihb = $("#install-hint"); if (ihb) ihb.remove();
        if (pr && pr.prompt) { pr.prompt(); if (pr.userChoice) pr.userChoice.then(function (c) { if (c && c.outcome === "accepted") toast("Added to your home screen ✓"); }); }
        break;
      }
      case "install-guide": {
        if (installPrompt) {
          var pr = installPrompt;
          installPrompt = null;
          installHintLive = false;
          var ihb = $("#install-hint"); if (ihb) ihb.remove();
          if (pr && pr.prompt) {
            pr.prompt();
            if (pr.userChoice) {
              pr.userChoice.then(function (c) {
                if (c && c.outcome === "accepted") toast("Added to your home screen ✓");
              });
            }
          }
          break;
        }
        var ua = nav().userAgent || "";
        if (isIOS(ua)) {
          openSheet(
            "<h3>Install " + esc(BRAND.name) + " on iPhone</h3>" +
            '<p class="muted">Add to your home screen in 3 quick steps:</p>' +
            '<div class="sheet-list" style="gap:10px;font-size:14px;margin-bottom:12px">' +
            '<div class="card" style="padding:12px 14px"><b>1.</b> Tap the Share button (<span aria-hidden="true">⎋</span>) in Safari\'s toolbar.</div>' +
            '<div class="card" style="padding:12px 14px"><b>2.</b> Scroll down and tap "Add to Home Screen" <span aria-hidden="true">➕</span>.</div>' +
            '<div class="card" style="padding:12px 14px"><b>3.</b> Tap "Add" at the top right.</div>' +
            '</div>' +
            '<button class="btn btn-primary btn-block" data-act="sheet-close">Got it</button>'
          );
          break;
        }
        openSheet(
          "<h3>Install " + esc(BRAND.name) + "</h3>" +
          '<p class="muted">Add ' + esc(BRAND.name) + ' to your home screen from your browser:</p>' +
          '<div class="sheet-list" style="gap:10px;font-size:14px;margin-bottom:12px">' +
          '<div class="card" style="padding:12px 14px"><b>1.</b> Tap the menu (<span aria-hidden="true">⋮</span>) in your browser.</div>' +
          '<div class="card" style="padding:12px 14px"><b>2.</b> Select "Install app" or "Add to Home screen".</div>' +
          '</div>' +
          '<button class="btn btn-primary btn-block" data-act="sheet-close">Got it</button>'
        );
        break;
      }
      case "pick-google-account": {
        var gName = el.getAttribute("data-name");
        var gEmail = el.getAttribute("data-email");
        closeSheet();
        signInWithGoogle({ name: gName, email: gEmail });
        break;
      }
      case "pick-google-another": {
        closeSheet();
        var entered = prompt("Enter Google account email:", "sweta.demo@gmail.com");
        if (entered && entered.trim()) {
          var cleanEmail = entered.trim();
          var rawName = cleanEmail.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, function (l) { return l.toUpperCase(); });
          signInWithGoogle({ name: rawName, email: cleanEmail });
        }
        break;
      }
      case "start-phone-onboard":
        if (isRealMode()) { signInWithGoogle(null, el); break; }
        store.authMethod = "phone"; save(); go("#onboard/city"); break;
      case "skip-onboarding":
        if (isRealMode()) { signInWithGoogle(null, el); break; }
        store.onboarded = true; save(); go("#home"); break;
      case "city-continue": { var ci = $("#city-input"); saveCity(ci ? ci.value : ""); go("#onboard/about"); break; }
      case "city-skip": saveCity(""); go("#onboard/about"); break;
      // Gate card and Me sheet both save through here; re-render opens the real
      // meetups / nearby view straight away once a city is set.
      case "save-city": {
        var src = $("#" + el.getAttribute("data-src"));
        var val = cleanCity(src ? src.value : "");
        if (!val) { if (src) src.focus(); toast("Type your city first"); break; }
        saveCity(val, el).then(function (ok) { if (ok) toast("City saved · " + val); });
        closeSheet(); rerender(); break;
      }
      case "clear-city": 
        saveCity("", el).then(function (ok) { if (ok) toast("City removed · meetups are off until you add one"); });
        closeSheet(); rerender(); break;
      case "edit-city":
        openSheet("<h3>Your city</h3><p class=\"muted\">Optional. Only meetups and Nearby moms use it.</p>" + cityField("sheet-city", "City") +
          '<div class="sheet-list"><button class="btn btn-primary btn-block" data-act="save-city" data-src="sheet-city" id="sheet-city-save">Save</button>' +
          (hasCity() ? '<button class="sheet-item danger" data-act="clear-city" id="sheet-city-clear">' + icon("close") + "<span>Remove city<small>Meetups and Nearby will ask again</small></span></button>" : "") +
          '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button></div>");
        var sc = $("#sheet-city"); if (sc) sc.focus();
        break;
      // Me tab: change nickname. The sheet input uses data-input="nick-edit" (not
      // "nick") so typing doesn't touch the store -- Cancel leaves her name as is.
      case "edit-nick": {
        var cur = store.profile.nickname || "";
        openSheet("<h3>Your nickname</h3><p class=\"muted\">Shown on posts and replies you don't make anonymously, and in Nearby if you turn it on. Posts you've already shared keep the name they were posted with.</p>" +
          '<div class="field"><label for="sheet-nick">Nickname</label>' +
          '<input class="input" id="sheet-nick" maxlength="' + NICK_MAX + '" value="' + esc(cur) + '" autocomplete="off" enterkeyhint="done" data-input="nick-edit"></div>' +
          '<div class="sheet-list"><button class="btn btn-primary btn-block" data-act="save-nick" id="sheet-nick-save"' + (cur.trim() ? "" : " disabled") + ">Save</button>" +
          '<button class="sheet-item" data-act="sheet-close" id="sheet-nick-cancel">' + icon("close") + "<span>Cancel</span></button></div>");
        var sn = $("#sheet-nick"); if (sn) { sn.focus(); sn.select(); }
        break;
      }
      case "save-nick": {
        var nin = $("#sheet-nick"), nv = cleanNick(nin ? nin.value : "");
        if (!nv) { if (nin) nin.focus(); toast("Type a nickname first"); break; }
        if (nv === store.profile.nickname) { closeSheet(); break; }
        saveNickname(nv, el).then(function (saved) {
          if (!saved) return;  // failure already toasted + reverted; sheet stays open to retry
          closeSheet(); rerender(); toast("Nickname saved · " + saved);
        });
        break;
      }
      case "toggle-stage": case "toggle-lang": {
        var arr = act === "toggle-stage" ? store.profile.stages : store.profile.langs, v = el.getAttribute("data-v");
        var i = arr.indexOf(v); if (i >= 0) arr.splice(i, 1); else arr.push(v);
        save(); el.setAttribute("aria-pressed", i < 0); break;
      }
      case "toggle-push": {
        // Permission is asked HERE, after the tap -- never on page load.
        var B2 = window.Backend, pu = B2 && B2.user;
        if (!pu || !B2.enablePush) { toast("Sign in to get notifications"); break; }
        var pf = el.getAttribute("data-field") || "notifyNewPosts";
        var other = pf === "notifyReplies" ? "notifyNewPosts" : "notifyReplies";
        var turnOn = !store[pf];
        el.disabled = true;
        (turnOn ? B2.enablePush(pu.uid, pf) : B2.disablePush(pu.uid, pf, !!store[other])).then(function () {
          store[pf] = turnOn; save();
          el.setAttribute("aria-checked", turnOn ? "true" : "false");
          // The first "on" also turns Replies on at the server: show it.
          if (turnOn) B2.getPushPref(pu.uid).then(function (pp) {
            store.notifyNewPosts = pp.notifyNewPosts; store.notifyReplies = pp.notifyReplies; save();
            if (parseHash().name === "me") rerender();
          }).catch(function () {});
          toast(turnOn ? "\ud83d\udd14 Notifications on" : "Notifications off");
        }).catch(function (e) {
          toast("Couldn\u2019t change notifications: " + ((e && e.message) || e));
        }).then(function () { el.disabled = false; });
        break;
      }
      case "toggle-anon-default":
        store.profile.anonByDefault = !store.profile.anonByDefault; if (!askDraft.sig) askDraft.anon = null; save();
        el.setAttribute("aria-checked", store.profile.anonByDefault);
        // Her profile on the server wins on the next load, so the choice must go there too.
        if (isRealMode() && window.Backend.user && store.onboarded) {
          busy(el);
          window.Backend.saveProfile(window.Backend.user.uid, { anonByDefault: store.profile.anonByDefault }).then(function () { el.disabled = false; }).catch(function (e) {
            store.profile.anonByDefault = !store.profile.anonByDefault; if (!askDraft.sig) askDraft.anon = null; save(); rerender();
            failToast("save this setting", null)(e);
          });
        }
        break;
      case "verify-phone":
        if (isRealMode()) { signInWithGoogle(null, el); break; }
        store.authMethod = "phone";
        el.textContent = "Sending…"; el.disabled = true;
        setTimeout(function () { store.verify.phone = true; save(); rerender(); toast("Code 482 913 auto-filled (demo) ✓"); }, 700); break;
      case "finish-onboarding":
        store.onboarded = true; save();
        if (window.Backend && window.Backend.isReal && window.Backend.user) {
           busy(el);
           window.Backend.saveProfile(window.Backend.user.uid, profileDoc()).then(function () {
             goHome(); toast("Welcome to the circle, " + store.profile.nickname + " 💛");
           }).catch(failToast("save your profile", el));
           break;
        }
        goHome(); toast("Welcome to the circle, " + store.profile.nickname + " 💛"); break;
      case "react": {
        if (isRealMode()) { reactLive(el); break; }
        var key = el.getAttribute("data-key") + ":" + el.getAttribute("data-r");
        if (store.reacted[key]) delete store.reacted[key]; else store.reacted[key] = true;
        save();
        var on = !!store.reacted[key];
        el.setAttribute("aria-pressed", on);
        var label = el.textContent.replace(/ · \d+$/, "").replace(/^\S+/, "").trim();
        var m = el.textContent.match(/ · (\d+)$/); var n = (m ? +m[1] : 0) + (on ? 1 : -1);
        el.innerHTML = el.querySelector(".e").outerHTML + label + (n > 0 ? " · " + n : "");
        if (on) { el.classList.remove("pop"); void el.offsetWidth; el.classList.add("pop"); }
        break;
      }
      case "join": store.joined[id] = store.joined[id] === false; save(); rerender(); toast(store.joined[id] === false ? "Left circle" : "Joined 💛"); break;
      case "ask-circle": askDraft.circle = (askDraft.circle === id ? null : id); askDraft.nudge = null; rerender(); break;
      case "ask-anon": askDraft.anon = !askDraft.anon; rerender(); break;
      case "ask-demo":
        if (!askDraft.circle) askDraft.circle = "toddlers";
        askDraft.title = askDraft.title || "Screen time for toddlers — what's normal?";
        askDraft.body = D.kindness.demoAsk; askDraft.nudge = kindnessScan(askDraft.body); rerender();
        setTimeout(function () { var n = $("#ask-nudge"); if (n) n.scrollIntoView({ behavior: "smooth", block: "center" }); }, 50); break;
      case "out-keep":
        tries().forEach(function (t) { if (t.id === id) noteTry(t, { ok: true }); });
        showOut(id, null); break;
      case "out-delete": {
        var o = byId(wentOut, id), oB = window.Backend;
        if (!o) break;
        o.busy = true; o.failed = false; drawOut();
        inTime(o.pid ? oB.deleteReply(o.pid, id, o.anon) : oB.deletePost(id, o.anon)).then(function () {
          deletedByHand(id);
          if (!o.pid && oB.posts) oB.posts = oB.posts.filter(function (p) { return p.id !== id; });
          if (o.pid && oB._currentReplies) oB._currentReplies = oB._currentReplies.filter(function (r) { return r.id !== id; });
          if (parseHash().name === "q" && parseHash().arg === id) go("#home"); else rerenderIdle();
          toast("Deleted");
        }).catch(function (e) { console.warn("MomSakhi: not deleted", e); o.busy = false; o.failed = true; drawOut(); });
        break;
      }
      case "ask-post": {
        if (!askDraft.title || askDraft.title.trim().length <= 4) break;
        var textToScan = askDraft.title + " " + askDraft.body;
        if (worryingScan(textToScan) && !askDraft.skipWorry) {
           showSafetySheet("ask-post-worry-skip");
           break;
        }
        var hits = kindnessScan(textToScan);
        if (hits.length && !askDraft.skipKind) { askDraft.nudge = hits; rerender(); setTimeout(function () { var n = $("#ask-nudge"); if (n) n.scrollIntoView({ behavior: "smooth", block: "center" }); }, 50); break; }
        var isAnon = !!askDraft.anon;
        var authorName = isAnon ? null : store.profile.nickname;
        var stages = store.profile.stages || [];
        var meta = stages.length ? "Mom · " + stages.join(", ") : "Mom";
        var cId = askDraft.circle || null;
        var cObj = cId ? circle(cId) : null;
        var cn = cObj ? cObj.name : "the circle";
        
        if (window.Backend && window.Backend.isReal) {
          if (!window.Backend.user) { toast("Please sign in to post"); go("#welcome"); break; }
          var first = wordsOf(askDraft), poster = window.Backend.user.uid;
          sendTry(null, "post", function (sid) {
            return window.Backend.addPost(poster, authorName, isAnon, cId, first.title, first.body, meta, D.me.hue, first.intent, first.photo, sid);
          }, function (sid) {
            if (isAnon) { store.myAnon = store.myAnon || {}; store.myAnon[sid] = true; save(); }
            if (window.Backend.posts && !window.Backend.posts.some(function (p) { return p.id === sid; })) {
              window.Backend.posts.unshift({
                id: sid,
                author: authorName,
                anon: isAnon,
                circle: cId,
                title: first.title,
                body: first.body,
                meta: meta,
                hue: D.me.hue,
                createdAt: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
                replyCount: 0,
                uid: isAnon ? undefined : poster,
                intent: first.intent,
                photo: first.photo,
                reactions: { hug: 0, been: 0, helpful: 0 }
              });
            }
            go("#q/" + sid); toast("Posted to " + cn + " 💛");
          });
          break;
        }

        var p = { id: "u" + Date.now(), circle: cId, anon: isAnon, author: authorName, hue: D.me.hue,
          meta: meta, time: "now", title: askDraft.title.trim(), body: askDraft.body.trim(), intent: askDraft.intent,
          photo: askDraft.photo,
          reactions: { hug: 0, been: 0, helpful: 0 }, answers: [] };
        store.posts.unshift(p); save();
        askDraft = freshAsk();
        go("#q/" + p.id); toast("Posted to " + cn + " 💛"); break;
      }
      case "kind-use": {
        var scope = el.getAttribute("data-scope");
        if (scope === "ask") { askDraft.title = softenText(askDraft.title, kindnessScan(askDraft.title)); askDraft.body = softenText(askDraft.body, askDraft.nudge); askDraft.nudge = null; }
        else { replyDraft.text = softenText(replyDraft.text, replyDraft.nudge); replyDraft.nudge = null; }
        rerender(); toast("Thank you for keeping it kind 💛"); break;
      }
      case "ask-intent": {
        var val = el.getAttribute("data-val");
        askDraft.intent = (askDraft.intent === val) ? null : val;
        rerender(); break;
      }
      case "kind-edit": {
        var sc = el.getAttribute("data-scope");
        if (sc === "ask") { askDraft.nudge = null; rerender(); $("#ask-body").focus(); } else { replyDraft.nudge = null; rerender(); $("#reply-text").focus(); }
        break;
      }
      case "kind-skip": {
        var s2 = el.getAttribute("data-scope");
        if (s2 === "ask") { askDraft.skipKind = true; askDraft.nudge = null; onClick({ target: $("#ask-post") }); askDraft.skipKind = false; }
        else { replyDraft.skipKind = true; replyDraft.nudge = null; onClick({ target: $("#reply-send") }); replyDraft.skipKind = false; }
        break;
      }
      case "reply-anon": replyDraft.anon = !replyDraft.anon; rerender(); break;
      case "reply-demo": {
        var rt = $("#reply-text"); if (rt) replyDraft.text = rt.value;
        if (!replyDraft.text.trim()) { replyDraft.nudge = null; toast("Type your reply first, then tap Try kindness check"); break; }
        var rhits = kindnessScan(replyDraft.text);
        replyDraft.nudge = rhits.length ? rhits : null;
        rerender();
        if (!rhits.length) toast("Looks kind to me \ud83d\udc9b");
        setTimeout(function () { var s = $("#screen"); s.scrollTop = s.scrollHeight; }, 30); break;
      }
      case "reply-send": {
        var txt = replyDraft.text.trim();
        if (!txt) { $("#reply-text").focus(); break; }
        if (worryingScan(txt) && !replyDraft.skipWorry) {
           showSafetySheet("reply-send-worry-skip");
           break;
        }
        var rh = kindnessScan(txt);
        if (rh.length && !replyDraft.skipKind) { replyDraft.nudge = rh; rerender(); setTimeout(function () { var s = $("#screen"); s.scrollTop = s.scrollHeight; }, 30); break; }
        var pid = replyDraft.pid;
        if (window.Backend && window.Backend.isReal) {
          // Real mode previously wrote replies to localStorage only, so nobody else
          // ever saw them. Now they go to Firestore and the listener re-renders.
          if (!window.Backend.user) { toast("Please sign in to reply"); go("#welcome"); break; }
          var rAnon = !!replyDraft.anon, replier = window.Backend.user.uid;
          sendTry(pid, "post your reply", function (sid) {
            return window.Backend.addReply(pid, replier, rAnon ? null : store.profile.nickname, rAnon, txt, D.me.hue, sid);
          }, function (sid) {
            if (rAnon) { store.myAnon = store.myAnon || {}; store.myAnon[pid + "_" + sid] = true; save(); }
            var shown = window.Backend._currentReplies;
            if (shown && onForm(pid) && !shown.some(function (r) { return r.id === sid; })) {
              shown.push({
                id: sid,
                author: rAnon ? null : store.profile.nickname,
                anon: rAnon,
                body: txt,
                hue: D.me.hue,
                createdAt: { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 },
                uid: rAnon ? undefined : replier,
                reactions: { hug: 0, been: 0, helpful: 0 }
              });
            }
            toast("Reply posted 💛");
            if (!onForm(pid)) return;
            rerender();
            setTimeout(function () { var s = $("#screen"); s.scrollTop = s.scrollHeight; }, 30);
          });
          break;
        }
        (store.answers[pid] = store.answers[pid] || []).push({ id: "ua" + Date.now(), anon: replyDraft.anon, author: replyDraft.anon ? null : store.profile.nickname, hue: D.me.hue, time: "now", body: txt, reactions: {} });
        save(); replyDraft.text = ""; replyDraft.nudge = null; rerender();
        setTimeout(function () { var s = $("#screen"); s.scrollTop = s.scrollHeight; }, 30);
        toast("Reply posted 💛"); break;
      }
      case "post-menu": {
        var pp = post(id);
        if (!pp || (pp.anon && checkingAnon(id, el))) break;
        var B = window.Backend;
        var isMine = false;
        if (!isRealMode()) {
           isMine = !!byId(store.posts, id);
        } else if (B && B.user) {
           isMine = (pp.uid && pp.uid === B.user.uid) || (pp.anon && !!(store.myAnon && store.myAnon[id]));
        }
        var canEdit = isMine || canModerate();
        var sheetEl = document.getElementById("sheet");
        if (sheetEl) sheetEl.setAttribute("data-pid", id);
        var items = '';
        if (canEdit) {
          items += '<button class="sheet-item" data-act="post-edit" data-id="' + id + '">' + icon("edit") + "<span>Edit post<small>Make changes to " + (isMine ? "your" : "this") + " post</small></span></button>";
        }
        if (canEdit) {
          items += '<button class="sheet-item danger" data-act="post-delete" data-id="' + id + '" data-mine="' + (isMine ? "1" : "") + '">' + icon("trash") + "<span>Delete post<small>Remove " + (isMine ? "your" : "this") + " post for good</small></span></button>";
        }
        if (!isMine) {
          items += '<button class="sheet-item" data-act="report-start" data-label="this post">' + icon("flag") + "<span>Report this post<small>Unkind, unsafe, spam or not from a mom</small></span></button>";
          items += '<button class="sheet-item" data-act="hide-post" data-id="' + id + '">' + icon("eyeoff") + "<span>Hide this post<small>You won't see it again</small></span></button>";
          if (pp.author) items += '<button class="sheet-item danger" data-act="block" data-who="' + esc(pp.author) + '" data-name="' + esc(pp.author) + '">' + icon("block") + "<span>Block " + esc(pp.author) + "<small>" + blockNote() + "</small></span></button>";
        }
        items += '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button>";
        openSheet("<h3>More options</h3><div class=\"sheet-list\">" + items + "</div>");
        break;
      }
      case "post-edit": {
        var pp = post(id);
        if (!pp) break;
        var html = '<div style="padding: 10px 0;">' +
                   '<h3 style="margin-bottom:12px;">Edit post</h3>' +
                   '<div class="field" style="margin-top:0"><label>Title</label><input type="text" id="edit-title" class="input" value="' + esc(pp.title) + '" maxlength="300"></div>' +
                   '<div class="field"><label>Body</label><textarea id="edit-body" class="input" style="min-height:120px;" maxlength="4000">' + esc(pp.body) + '</textarea></div>' +
                   '<div style="display:flex;gap:10px;margin-top:20px;">' +
                   '<button class="btn btn-ghost" data-act="sheet-close" style="flex:1">Cancel</button>' +
                   '<button class="btn btn-primary" data-act="post-save" data-id="' + id + '" style="flex:1">Save changes</button>' +
                   '</div></div>';
        openSheet(html);
        break;
      }
      case "post-save": {
        var pp = post(id);
        if (!pp) break;
        var newTitle = document.getElementById("edit-title").value.trim();
        var newBody = document.getElementById("edit-body").value.trim();
        if (!newTitle) break;
        if (isRealMode()) {
           busy(el);
           window.Backend.updatePost(id, newTitle, newBody).then(function() {
               pp.title = newTitle; pp.body = newBody; pp.editedAt = Date.now();
               closeSheet(); rerender(); toast("Post updated 💛");
           }).catch(failToast("update your post", el));
           break;
        }
        pp.title = newTitle; pp.body = newBody; pp.editedAt = Date.now();
        save(); closeSheet(); rerender(); toast("Post updated 💛");
        break;
      }
      case "answer-menu": {
        var pid = el.getAttribute("data-pid");
        var rid = el.getAttribute("data-id");
        var p = post(pid);
        var ans = p ? answersFor(p).filter(function(a) { return a.id === rid; })[0] : null;
        if (!ans || (ans.anon && checkingAnon(pid + "_" + rid, el))) break;
        var au = ans.author;
        var B = window.Backend;
        var isMine = false;
        if (!isRealMode()) {
           isMine = !!(store.answers[pid] && store.answers[pid].some(function(x) { return x.id === rid; }));
        } else if (B && B.user) {
           isMine = (ans.uid && ans.uid === B.user.uid) || (ans.anon && !!(store.myAnon && store.myAnon[pid + "_" + rid]));
        }
        var canEdit = isMine || canModerate();
        var sheetEl = document.getElementById("sheet");
        if (sheetEl) sheetEl.setAttribute("data-pid", pid);
        var items = '';
        if (canEdit) {
          items += '<button class="sheet-item" data-act="answer-edit" data-pid="' + pid + '" data-id="' + rid + '">' + icon("edit") + "<span>Edit reply<small>Make changes to " + (isMine ? "your" : "this") + " reply</small></span></button>";
          items += '<button class="sheet-item danger" data-act="answer-delete" data-pid="' + pid + '" data-id="' + rid + '" id="answer-delete">' + icon("trash") + "<span>Delete reply<small>Remove " + (isMine ? "your" : "this") + " reply for good</small></span></button>";
        }
        if (!isMine) {
          items += '<button class="sheet-item" data-act="report-start" data-label="this reply" data-rid="' + esc(rid) + '">' + icon("flag") + "<span>Report this reply<small>Unkind, unsafe, spam or not from a mom</small></span></button>";
          if (au) items += '<button class="sheet-item danger" data-act="block" data-who="' + esc(au) + '" data-name="' + esc(au) + '">' + icon("block") + "<span>Block " + esc(au) + "<small>" + blockNote() + "</small></span></button>";
        }
        items += '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Cancel</span></button>";
        openSheet("<h3>More options</h3><div class=\"sheet-list\">" + items + "</div>");
        break;
      }
      case "answer-edit": {
        var pid = el.getAttribute("data-pid");
        var rid = el.getAttribute("data-id");
        var p = post(pid);
        var ans = p ? answersFor(p).filter(function(a) { return a.id === rid; })[0] : null;
        if (!ans) break;
        var html = '<div style="padding: 10px 0;">' +
                   '<h3 style="margin-bottom:12px;">Edit reply</h3>' +
                   '<div class="field" style="margin-top:0"><textarea id="edit-body" class="input" style="min-height:120px;" maxlength="4000">' + esc(ans.body) + '</textarea></div>' +
                   '<div style="display:flex;gap:10px;margin-top:20px;">' +
                   '<button class="btn btn-ghost" data-act="sheet-close" style="flex:1">Cancel</button>' +
                   '<button class="btn btn-primary" data-act="answer-save" data-pid="' + pid + '" data-id="' + rid + '" style="flex:1">Save changes</button>' +
                   '</div></div>';
        openSheet(html);
        break;
      }
      case "answer-delete": {
        if (!window.confirm("Delete this reply? This can't be undone.")) break;
        var dpid2 = el.getAttribute("data-pid"), drid = el.getAttribute("data-id");
        if (liveOrLoading()) {
          if (!isRealMode()) { toast("Still connecting \u2014 try again in a moment"); break; }
          var dp2 = post(dpid2);
          var dans = dp2 ? answersFor(dp2).filter(function (a) { return a.id === drid; })[0] : null;
          busy(el);
          window.Backend.deleteReply(dpid2, drid, !!(dans && dans.anon)).then(function () {
            var B2 = window.Backend;
            if (B2._currentReplies) B2._currentReplies = B2._currentReplies.filter(function (a) { return a.id !== drid; });
            if (store.myAnon) { delete store.myAnon[dpid2 + "_" + drid]; save(); }
            deletedByHand(drid);
            closeSheet(); rerender(); toast("Reply deleted");
          }).catch(failToast("delete your reply", el));
          break;
        }
        if (store.answers[dpid2]) store.answers[dpid2] = store.answers[dpid2].filter(function (a) { return a.id !== drid; });
        save(); closeSheet(); rerender(); toast("Reply deleted"); break;
      }
      case "answer-save": {
        var pid = el.getAttribute("data-pid");
        var rid = el.getAttribute("data-id");
        var newBody = document.getElementById("edit-body").value.trim();
        if (!newBody) break;
        if (isRealMode()) {
           busy(el);
           window.Backend.updateReply(pid, rid, newBody).then(function() {
               var p = post(pid);
               var ans = p ? answersFor(p).filter(function(a) { return a.id === rid; })[0] : null;
               if (ans) { ans.body = newBody; ans.editedAt = Date.now(); }
               closeSheet(); rerender(); toast("Reply updated 💛");
           }).catch(failToast("update your reply", el));
           break;
        }
        var p = post(pid);
        var ans = p ? answersFor(p).filter(function(a) { return a.id === rid; })[0] : null;
        if (ans) { ans.body = newBody; ans.editedAt = Date.now(); save(); }
        closeSheet(); rerender(); toast("Reply updated 💛");
        break;
      }
      case "mom-menu": { var mm = mom(id); reportSheet({ title: mm.nickname, subject: "this profile", momId: id, name: mm.nickname }); break; }
      case "hi": case "hi-ignore": case "hi-menu": case "chat-retry": case "chat-report": case "chat-report-send": case "chat-block": case "chat-unblock": chatAct(act, id, el); break;
      case "chat-menu": { if (isRealMode()) { chatAct(act, id, el); break; } var cm = mom(id); reportSheet({ title: "Chat with " + cm.nickname, subject: "this conversation", momId: id, name: cm.nickname }); break; }
      case "ask-post-worry-skip":
        askDraft.skipWorry = true;
        closeSheet();
        onClick({ target: $("#ask-post") });
        askDraft.skipWorry = false;
        break;
      case "reply-send-worry-skip":
        replyDraft.skipWorry = true;
        closeSheet();
        onClick({ target: $("#reply-send") });
        replyDraft.skipWorry = false;
        break;
      case "sheet-close-then-safety":
        closeSheet();
        go("#safety");
        break;
      case "sheet-close": closeSheet(); break;
      case "feedback": closeSheet(); openFeedback(); break;
      case "fb-kind": {
        var fk = el.getAttribute("data-v");
        fbDraft.kind = fbDraft.kind === fk ? null : fk;
        Array.prototype.forEach.call(document.querySelectorAll('#fb-sheet [data-act="fb-kind"]'), function (c) { c.setAttribute("aria-pressed", String(c.getAttribute("data-v") === fbDraft.kind)); });
        break;
      }
      case "fb-contact": fbDraft.contactOk = !fbDraft.contactOk; el.setAttribute("aria-checked", String(fbDraft.contactOk)); break;
      case "fb-send": sendFeedback(el); break;
      case "report-start": {
        var lbl = el.getAttribute("data-label"), about = el.getAttribute("data-rid") || "";
        openSheet("<h3>Why are you reporting " + esc(lbl) + '?</h3><p class="muted">They won\'t know it was you.</p><div class="sheet-list">' +
          REPORT_REASONS.map(function (r) { return '<button class="sheet-item" data-act="report-done" data-rid="' + esc(about) + '">' + icon("flag") + "<span>" + r + "</span></button>"; }).join("") + "</div>");
        break;
      }
      case "report-done":
        if (window.Backend && window.Backend.isReal && window.Backend.user) {
           var reason = (el.textContent || "reported").trim();
           busy(el);
           window.Backend.addReport(document.getElementById("sheet").getAttribute("data-pid") || "unknown", reason, window.Backend.user.uid, el.getAttribute("data-rid")).then(function () {
             closeSheet(); toast("Thanks — a moderator will review within 24h");
           }).catch(failToast("send your report", el));
           break;
        }
        // Demo mode: keep the report on this device so Moderation (demo) can show it.
        store.reports = store.reports || [];
        store.reports.unshift({ id: "r" + Date.now(), postId: document.getElementById("sheet").getAttribute("data-pid") || "unknown",
          reason: (el.textContent || "reported").trim(), createdAt: Date.now() });
        save(); closeSheet(); toast("Thanks — a moderator will review within 24h"); break;
      case "post-delete": {
        if (!window.confirm("Delete this post? This can't be undone.")) break;
        var dpid = el.getAttribute("data-id");
        var dB = window.Backend;
        if (liveOrLoading()) {
          if (!isRealMode()) { toast("Still connecting \u2014 try again in a moment"); break; }
          busy(el);
          // Moderators cascade (replies + reports); an author can only delete her own post
          // (rules stop her deleting other moms' replies or reading reports).
          var dp = modState.isMod ? dB.removePost(dpid) : dB.deletePost(dpid, !!(post(dpid) && post(dpid).anon));
          dp.then(function () {
            if (dB.posts) dB.posts = dB.posts.filter(function (p) { return p.id !== dpid; });
            deletedByHand(dpid);
            closeSheet(); go("#home"); rerender(); toast("Post deleted");
          }).catch(failToast("delete the post", el));
          break;
        }
        store.posts = store.posts.filter(function (p) { return p.id !== dpid; });
        if (store.hidden.indexOf(dpid) < 0) store.hidden.push(dpid);
        store.reports = (store.reports || []).filter(function (r) { return r.postId !== dpid; });
        save(); closeSheet(); go("#home"); toast("Post deleted"); break;
      }
      case "mod-remove": {
        var rpid = el.getAttribute("data-pid");
        if (!window.confirm("Remove this post for everyone? Its replies and reports will be deleted too.")) break;
        if (isRealMode()) {
          busy(el);
          window.Backend.removePost(rpid).then(function () { toast("Post removed"); })
            .catch(failToast("remove the post", el));
          break;
        }
        store.posts = store.posts.filter(function (p) { return p.id !== rpid; });
        if (store.hidden.indexOf(rpid) < 0) store.hidden.push(rpid); // built-in demo posts can only be hidden
        store.reports = (store.reports || []).filter(function (r) { return r.postId !== rpid; });
        save(); rerender(); toast("Post removed"); break;
      }
      case "mod-keep": {
        if (!window.confirm("Keep it and dismiss the report?")) break;
        if (isRealMode()) {
          busy(el);
          window.Backend.deleteReport(id).then(function () { toast("Report dismissed"); })
            .catch(failToast("dismiss the report", el));
          break;
        }
        store.reports = (store.reports || []).filter(function (r) { return r.id !== id; });
        save(); rerender(); toast("Report dismissed — post kept"); break;
      }
      case "copy-uid": {
        var myUid = (window.Backend && window.Backend.user) ? window.Backend.user.uid : "";
        if (!myUid) break;
        var askCopy = function () { window.prompt("Copy your account ID:", myUid); };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(myUid).then(function () { toast("Account ID copied"); }).catch(askCopy);
        } else askCopy();
        break;
      }
      case "sign-out":
        if (window.Backend && window.Backend.isReal) {
           // Leaving Nearby can take 5 s on a poor connection: say so, and take one tap only.
           var left = true;
           busy(el); (el.querySelector(".grow") || el).textContent = "Signing out\u2026";
           // Signing out clears this phone, so her account must have the lists first.
           var safe = !keptChanges(store.keptBase, keptNow()).length ? Promise.resolve(true)
             : Promise.race([syncKept(), new Promise(function (res) { setTimeout(function () { res(false); }, 5000); })]);
           safe.then(function (ok) {
             if (!ok && !window.confirm("We couldn't save who you blocked and the posts you hid or saved. If you sign out now, that list is lost. Sign out anyway?")) { rerender(); return "stay"; }
             return leaveNearby().then(function (ok) { left = ok; return window.Backend.signOut(); });
           }).then(function(r) {
             if (r === "stay") return;
             localStorage.removeItem(STORE_KEY); store = freshStore(); dropDrafts();
             go("#welcome"); toast(left ? "Signed out" : "Signed out, but you're still in Nearby");
           }).catch(function (e) { rerender(); failToast("sign you out", null)(e); });
        }
        break;
      case "hide-post": store.hidden.push(id); save(); syncKept(); closeSheet(); go("#home"); toast("Post hidden"); break;
      case "block": {
        var who = el.getAttribute("data-who"), nm = el.getAttribute("data-name");
        if (store.blocked.indexOf(who) < 0) store.blocked.push(who);
        save(); syncKept(); closeSheet(); rerender(); toast(nm + " is blocked"); break;
      }
      case "blocked-list": {
        var bl = store.blocked.map(function (b) { var bm = mom(b); var n2 = bm ? bm.nickname : b;
          return '<button class="sheet-item" data-act="unblock" data-who="' + esc(b) + '">' + avatar(n2, bm ? bm.hue : "plum", "sm") + "<span>" + esc(n2) + "<small>Tap to unblock</small></span></button>"; }).join("");
        bl += chatBlocks().map(function (u) { return '<button class="sheet-item" data-act="chat-unblock" data-id="' + esc(u) + '">' + avatar(chatName(u), "plum", "sm") + "<span>" + esc(chatName(u)) + "<small>Blocked in chat too · tap to unblock</small></span></button>"; }).join("");
        openSheet('<h3>Blocked moms</h3><p class="muted">' + (isRealMode() ? "You won\'t see their posts, replies or Nearby entry, except posts they make anonymously. They can still see yours." : "Blocked moms can\'t see you, message you, or reply to you.") + '</p><div class="sheet-list">' + (bl || '<p class="tiny" style="padding:10px 4px">No one blocked. 🌿</p>') + '<button class="sheet-item" data-act="sheet-close">' + icon("close") + "<span>Close</span></button></div>");
        break;
      }
      case "unblock": store.blocked = store.blocked.filter(function (b) { return b !== el.getAttribute("data-who"); }); save(); syncKept(); closeSheet(); rerender(); toast("Unblocked"); break;
      case "guidelines":
        openSheet('<h3>Our promise to each other</h3><div class="sheet-list" style="gap:10px;font-size:14px">' +
          ["💛 Assume every mom is doing her best.", "🙅🏽‍♀️ No shaming — feeding, sleep, work, culture or choices.", "🔒 What's shared here stays here.", "🩺 Advice isn't a diagnosis. Experts are badged.", "🚩 Report anything that feels off. We act within 24h."].map(function (g) { return '<div class="card" style="padding:12px 14px">' + g + "</div>"; }).join("") +
          '<button class="btn btn-primary btn-block" data-act="sheet-close" style="margin-top:6px">I promise</button></div>');
        break;
      case "nearby-retry": syncNearby(true); rerender(); break;
      case "nearby-live": {
        var nb = window.Backend, now = near, on = !near.mine, entry = nearbyEntry();
        if (!nb.user || near.busy || (on && !entry)) break;
        near.busy = true; busy(el);
        nb.setNearby(nb.user.uid, on ? entry : null).then(function () {
          if (near !== now) return;  // signed out or switched account meanwhile
          near.busy = false; setNearMine(on ? entry : null); nearbyChanged();
          toast(on ? "You're shown in Nearby" : "You're out of Nearby · entry deleted");
        }).catch(function (e) {
          if (near !== now) return;
          near.busy = false; rerender();
          failToast(on ? "turn on Nearby" : "turn off Nearby", null)(e);
        });
        break;
      }
      case "nearby-on": store.nearbyOn = true; save(); render(); toast("You're visible at neighbourhood level only"); break;
      case "nearby-toggle": store.nearbyOn = !store.nearbyOn; save(); el.setAttribute("aria-checked", store.nearbyOn); toast(store.nearbyOn ? "Visible to nearby moms (neighbourhood only)" : "You're hidden from Nearby"); break;
      case "hood": nearbyFilter = nearbyFilter === id ? null : id; rerender(); break;
      case "hood-clear": nearbyFilter = null; rerender(); break;
      case "say-hi": {
        var sm = mom(id);
        store.req[id] = "pending"; save(); rerender(); toast("Hi sent to " + sm.nickname + " 👋");
        // Mock the other mom accepting a moment later so the unlock is demoable.
        setTimeout(function () {
          store.req[id] = "accepted"; save();
          if (parseHash().name === "nearby") rerender();
          toast(sm.nickname + " said hi back — chat unlocked 🎉");
        }, 2600);
        break;
      }
      case "rsvp": {
        store.rsvp = store.rsvp || {};
        store.rsvp[id] = !store.rsvp[id];
        save();
        rerender();
        toast(store.rsvp[id] ? "You're going! We'll remind you the day before 🌼" : "RSVP removed");
        break;
      }
      case "toggle-save": {
        store.saved = store.saved || {};
        if (store.saved[id]) {
          delete store.saved[id];
          toast("Post removed from saved");
        } else {
          store.saved[id] = true;
          toast("Post saved to bookmarks ⭐");
        }
        save(); syncKept();
        rerender();
        break;
      }
      case "home-seg": homeSeg = el.getAttribute("data-v"); rerender(); break;
      case "home-type": homeType = el.getAttribute("data-v"); rerender(); break;
      case "share-post": {
        // Web Share where there is one; else copy the link; else WhatsApp. Only a
        // link and a generic line go out: no title, body or name.
        var shareUrl = appLink(location) + "#q/" + el.getAttribute("data-id");
        var sp = post(el.getAttribute("data-id"));
        var shareText = (sp && sp.intent === "experience") ? "A mom shared what worked for her on " + BRAND.name + " 🌱" : "A mom could use some support on " + BRAND.name + " 💛";
        var wa = function () { window.open("https://wa.me/?text=" + encodeURIComponent(shareText + " " + shareUrl), "_blank"); };
        if (navigator.share) navigator.share({ title: BRAND.name, text: shareText, url: shareUrl }).catch(function () { /* closed */ });
        else if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(shareUrl).then(function () { toast("Link copied ✓"); }, wa);
        else wa();
        break;
      }
      case "create-meetup": openCreateMeetupSheet(); break;
      case "meet-retry": case "meet-save": case "meet-menu": case "meet-rsvp": case "meet-going":
      case "meet-leave": case "meet-cancel": case "mod-meet-remove": meetAct(act, id, el); break;
      case "save-meetup": {
        var t = $("#new-meetup-title"), d = $("#new-meetup-date"), tm = $("#new-meetup-time"), p = $("#new-meetup-place"), c = $("#new-meetup-circle"), ds = $("#new-meetup-desc");
        var title = t ? t.value.trim() : "";
        var dateVal = d ? d.value.trim() : "";
        var timeVal = tm ? tm.value.trim() : "10:00 AM";
        var placeVal = p ? p.value.trim() : "";
        var circleId = c ? c.value : "";
        var descVal = ds ? ds.value.trim() : "";
        if (!title || title.length < 3) { toast("Please add a title for your meetup"); if (t) t.focus(); break; }
        if (!placeVal) { toast("Please specify a location"); if (p) p.focus(); break; }
        var dateObj = dateVal ? new Date(dateVal + "T00:00:00") : new Date();
        var months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
        var days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
        var mStr = months[dateObj.getMonth()];
        var dStr = String(dateObj.getDate());
        var wStr = days[dateObj.getDay()];
        var cObj = circle(circleId);
        var cName = cObj ? cObj.name : "Community";
        var newEv = {
          id: "ev_" + Date.now(),
          title: title,
          emoji: "🗓️",
          month: mStr,
          date: dStr,
          day: wStr,
          time: timeVal,
          place: placeVal,
          city: store.city || "",
          host: store.profile.nickname || "SunnyMom",
          hue: store.profile.hue || "teal",
          going: 1,
          tags: [cName, "Mom-hosted"],
          desc: descVal || ("A casual meetup hosted by " + (store.profile.nickname || "a mom") + ".")
        };
        store.customEvents = store.customEvents || [];
        store.customEvents.unshift(newEv);
        store.rsvp = store.rsvp || {};
        store.rsvp[newEv.id] = true;
        save();
        closeSheet();
        rerender();
        go("#meetup/" + newEv.id);
        toast("Meetup created! 🎉");
        break;
      }
      case "ask-add-photo": { var fi = $("#ask-photo-input"); if (fi) fi.click(); break; }
      case "ask-remove-photo": askDraft.photo = null; rerender(); break;
      case "expand-photo": { var url = el.getAttribute("data-url"); if (url) openPhotoModal(url); break; }
      case "seg": meetupsSeg = el.getAttribute("data-v"); rerender(); break;
      case "policy": store.msgPolicy = el.getAttribute("data-v"); save(); rerender(); break;
      case "chat-send": {
        if (isRealMode()) { chatAct(act, id, el); break; }
        var ta = $("#chat-text"), t = ta.value.trim();
        if (!t) { ta.focus(); break; }
        var now = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        store.chats[id].push({ from: "me", text: t, time: now }); save(); render(true);
        var msgsEl = $("#msgs");
        msgsEl.insertAdjacentHTML("beforeend", '<div class="typing" id="typing"><i></i><i></i><i></i></div>');
        $("#screen").scrollTop = $("#screen").scrollHeight;
        setTimeout(function () {
          store.chats[id].push({ from: "them", text: MOCK_REPLIES[store.chats[id].length % MOCK_REPLIES.length], time: now }); save();
          if (parseHash().name === "chat") render(true);
          var s = $("#screen"); s.scrollTop = s.scrollHeight;
        }, 1400);
        break;
      }
      case "soon": toast("Coming soon in the real app ✨"); break;
      case "wl-submit": {
        if (!window.Backend || !window.Backend.isReal) { toast("Waitlist not wired in demo"); return; }
        var name = document.getElementById("wl-name") ? document.getElementById("wl-name").value.trim() : "";
        var city = document.getElementById("wl-city") ? document.getElementById("wl-city").value.trim() : "";
        var note = document.getElementById("wl-note") ? document.getElementById("wl-note").value.trim() : "";
        if (!name) { toast("Please let us know your name or nickname"); return; }
        access.busy = true; el.disabled = true; rerender();
        window.Backend.requestInvite(name, city, note).then(function() {
          store.waitlisted = true; save(); access.busy = false; rerender();
        }).catch(function(e) {
          access.busy = false; access.error = String(e.message || e); rerender();
        });
        break;
      }
      case "wl-remove": {
        if (!confirm("Remove this person from the waitlist?")) return;
        if (window.Backend && window.Backend.isReal) {
          window.Backend.deleteWaitlist(el.getAttribute("data-uid"));
        }
        break;
      }
      case "invite-redeem": { var ic = $("#invite-code"); redeemInvite(ic ? ic.value : access.code); break; }
      case "invite-create": createInviteFromForm(el); break;
      case "invite-copy": copyInvite(el.getAttribute("data-code")); break;
      case "invite-share": {
        var shc = el.getAttribute("data-code");
        if (navigator.share) navigator.share({ title: BRAND.name, text: "You\u2019re invited to " + BRAND.name + " \u2014 " + BRAND.tagline + " Your invite code: " + shc, url: inviteLink(shc) }).catch(function () { /* closed */ });
        break;
      }
      case "invite-disable": {
        var dc = el.getAttribute("data-code"), du = parseInt(el.getAttribute("data-uses"), 10) || 0;
        busy(el);
        window.Backend.disableInvite(dc, du).then(function () { toast("Code disabled · " + dc); }).catch(failToast("disable the code", el));
        break;
      }
      case "invite-delete": {
        var xc = el.getAttribute("data-code");
        if (!window.confirm("Delete invite code " + xc + "? Moms who already joined with it stay members.")) break;
        busy(el);
        window.Backend.deleteInvite(xc).then(function () { toast("Code deleted · " + xc); }).catch(failToast("delete the code", el));
        break;
      }
      case "reset": localStorage.removeItem(STORE_KEY); store = freshStore(); askDraft = { circle: null, title: "", body: "", anon: null, nudge: null }; go("#welcome"); toast("Demo reset"); break;
    }
  }
  function onInput(e) {
    if (e.target.closest("#meet-form")) meetDraft[e.target.id] = e.target.value;  // Back closes the form
    var k = e.target.getAttribute("data-input");
    if (!k) return;
    var v = e.target.value;
    if (k === "nick") {
      store.profile.nickname = v.trim() ? v.trim() : ""; save();
      var b = $("#about-continue"); if (b) b.disabled = !v.trim();
    } else if (k === "invite-code") {
      access.code = v.trim().toUpperCase().slice(0, 24);
      var jb = $("#invite-submit"); if (jb && !access.busy) jb.disabled = !v.trim();
    } else if (k === "nick-edit") {
      var nb = $("#sheet-nick-save"); if (nb) nb.disabled = !v.trim();
    } else if (k === "ask-title" || k === "ask-body") {
      askDraft[k === "ask-title" ? "title" : "body"] = v;
      var canPost = askDraft.title.trim().length > 4;
      var bt = $("#ask-post"); if (bt) bt.disabled = !canPost;
      var hint = $("#ask-hint"); if (hint) hint.style.display = canPost ? "none" : "";
    } else if (k === "fb-text") {
      fbDraft.text = v.slice(0, FEEDBACK_MAX);
      var fc = $("#fb-count"); if (fc) fc.textContent = fbDraft.text.length + " / " + FEEDBACK_MAX;
      var fs = $("#fb-send"); if (fs && !fbDraft.sending) fs.disabled = !fbDraft.text.trim();
    } else if (k === "chat-text") {
      chat.drafts[e.target.getAttribute("data-id")] = v;
      e.target.style.height = "auto"; e.target.style.height = Math.min(120, e.target.scrollHeight) + "px";
      $("#chat-count").textContent = v.length > CHAT_MAX - 100 ? v.length + " / " + CHAT_MAX : "";
    } else if (k === "reply-text") {
      replyDraft.text = v;
      e.target.style.height = "auto"; e.target.style.height = Math.min(120, e.target.scrollHeight) + "px";
    }
    keepDrafts();
  }
  function onKey(e) {
    if (e.key === "Escape") closeSheet();
    if (e.key === "Enter" && !e.shiftKey && e.target.id === "chat-text") { e.preventDefault(); $("#chat-send").click(); }
    if (e.key === "Enter" && e.target.id === "invite-code") { e.preventDefault(); var isb = $("#invite-submit"); if (isb && !isb.disabled) isb.click(); }
    if (e.key === "Enter" && e.target.id === "sheet-nick") { e.preventDefault(); var nsb = $("#sheet-nick-save"); if (nsb && !nsb.disabled) nsb.click(); }
    if (e.key === "Enter" && e.target.getAttribute && e.target.getAttribute("data-city-input")) {
      e.preventDefault();
      var cbtn = e.target.id === "city-input" ? $("#city-continue") : $('[data-act="save-city"][data-src="' + e.target.id + '"]');
      if (cbtn) cbtn.click();
    }
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("g.hood")) { e.preventDefault(); onClick({ target: e.target }); }
  }

  function showcase() {
    var links = [["#welcome", "Welcome"], ["#onboard/city", "City picker"], ["#onboard/about", "About you"], ["#onboard/verify", "Verification"], ["#home", "Home feed"],
      ["#ask", "Ask"], ["#q/p1", "Question + expert"], ["#nearby", "Nearby moms"], ["#meetups", "Meetups"], ["#chat/m1", "Chat"], ["#me", "Profile & privacy"]];
    var sc = $("#showcase");
    if (sc) sc.innerHTML = '<div class="sc-logo">' + logoMark() + '<span class="logo-word">' + esc(BRAND.name) + "</span></div>" +
      "<h2>" + esc(BRAND.tagline) + "</h2><p>" + esc(BRAND.blurb) + "</p>" +
      '<div class="sc-links">' + links.map(function (l) { return '<a href="' + l[0] + '">' + l[1] + "</a>"; }).join("") + "</div>" +
      "<small>" + (isRealMode() ? esc(BRAND.name) + " · v0.1 · beta" : "Clickable prototype · mock data only · all people are fictional") + "</small>";
  }

  // "Demo mode" badge. Shown ONLY once Backend.ready has resolved with isReal
  // false: Backend.isReal is false while the Firebase SDK is still loading, so
  // checking it at DOMContentLoaded labelled real mode as demo.
  function showDemoLabel() {
    if (document.getElementById("demo-label")) return;
    var d = document.createElement("div");
    d.id = "demo-label";
    d.innerHTML = "Demo mode";
    d.style = "position:fixed;bottom:env(safe-area-inset-bottom, 5px);right:5px;font-size:10px;background:rgba(0,0,0,0.5);color:#fff;padding:2px 6px;border-radius:4px;z-index:9999;pointer-events:none;";
    document.body.appendChild(d);
  }

  // Firestore listeners. Rules require sign-in to read, and an onSnapshot error
  // kills the listener permanently, so we (re)subscribe on every sign-in and tear
  // down on sign-out instead of subscribing once at load.
  //
  // Self-healing (2026-10-09, "the other mom has to reload to see a new post"):
  // an onSnapshot error used to just show a toast, leaving the feed frozen until a
  // reload. Now a failed listener is marked dead and re-attached once after a
  // backoff (2s, 4s ... 60s), and immediately when the tab becomes visible again or
  // the browser comes back online. This is NOT polling: while a listener is healthy
  // nothing runs; Firestore pushes changes over its one open stream.
  var live = { postsDead: false, repliesDead: false, marksDead: false, retry: 0, timer: null, postsSig: null, repliesSig: null };
  // quiet: no toast (her markers only drive pressed state; the cache covers a miss).
  function healListener(kind, what, quiet) {
    return function (e) {
      var B = window.Backend;
      if (kind === "posts") { B._unsubPosts = null; live.postsDead = true; }
      else if (kind === "marks") { B._unsubMarks = null; live.marksDead = true; }
      else { B._unsubReplies = null; live.repliesDead = true; }
      if (live.retry === 0 && !quiet) failToast(what, null)(e);
      else console.error("MomSakhi: listener failed again (" + kind + ")", e);
      var wait = Math.min(60000, 2000 * Math.pow(2, live.retry++));
      clearTimeout(live.timer);
      live.timer = setTimeout(reviveListeners, wait);
    };
  }
  // i_7d4d39: back in the foreground after 3 s+ hidden (Android backgrounds the
  // WebView and its channel can die without an error): open fresh listeners so
  // posts written meanwhile arrive at once. Healthy short blips just revive.
  var hiddenAt = 0;
  function resumeFeed(e) {
    if (document.hidden) { hiddenAt = hiddenAt || Date.now(); return; }
    var away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    var B = window.Backend;
    if (B && B.isReal && B.user && (away >= 3000 || (e && e.persisted))) {
      syncPosts(true); syncNearby(true); syncKept(); lookForTries();
      if (parseHash().name === "q") syncReplies();
      return;
    }
    reviveListeners();
  }
  function reviveListeners() {
    var B = window.Backend;
    if (!B || !B.isReal || !B.user) return;
    if (keptChanges(store.keptBase, keptNow()).length) syncKept();
    lookForTries();
    if (live.postsDead) syncPosts();
    if (live.repliesDead) syncReplies();
    if (live.marksDead) syncMarks();
    if (near.error || chat.error) syncNearby(true);
  }
  // Snapshot "shape" minus reaction counts: equal before/after means only
  // reactions moved, so patchReactions() is enough and nothing re-renders.
  function contentSig(list) {
    try {
      return JSON.stringify((list || []).map(function (d) {
        var c = {}; for (var k in d) if (k !== "reactions" && k !== "time") c[k] = d[k]; return c;
      }));
    } catch (e) { return "x" + Math.random(); }
  }
  function syncReplies() {
    var B = window.Backend;
    if (!B || !B.isReal) return;
    var r = parseHash();
    if (B._unsubReplies) { B._unsubReplies(); B._unsubReplies = null; }
    B._currentReplies = [];
    live.repliesDead = false;
    live.repliesSig = null;
    if (r.name !== "q" || !r.arg || !B.user || !hasAccess()) return;
    fetchOpened(r.arg);
    B._unsubReplies = B.listenReplies(r.arg, function(reps) {
      live.retry = 0;
      var sig = contentSig(reps), same = sig === live.repliesSig;
      live.repliesSig = sig;
      B._currentReplies = reps;
      lookIfSeen(reps);
      if (parseHash().name === "q" && parseHash().arg === r.arg) { if (same) patchReactions(); else rerender(); }
    }, healListener("replies", "load replies"));
  }
  // Her own reaction markers (pressed state on every device). Re-attached on every
  // auth change; resetReactions() drops the previous mom's state first.
  function resetReactions() { reactState.mine = null; reactState.pending = {}; }
  function syncMarks() {
    var B = window.Backend;
    if (B._unsubMarks) { B._unsubMarks(); B._unsubMarks = null; }
    live.marksDead = false;
    if (!B.user || !B.listenMyReactions || !hasAccess()) return;
    var uid = B.user.uid;
    B._unsubMarks = B.listenMyReactions(uid, function (mine) {
      live.retry = 0;
      if (!B.user || B.user.uid !== uid) return;
      reactState.mine = mine;
      store.reactedLive = Object.assign({}, mine); store.reactedLiveUid = uid; save();
      patchReactions();
    }, healListener("marks", "load your reactions", true));
  }
  // Tap on a reaction in real mode. One write per button at a time (double taps
  // while it is in flight are ignored); the button flips at once (optimistic),
  // Firestore's latency compensation moves the count at once, and a denied or
  // failed write flips both back and tells her why.
  function reactLive(el) {
    var B = window.Backend;
    var bk = el.getAttribute("data-key"), r = el.getAttribute("data-r"), k = bk + ":" + r;
    if (!B.user || !B.setReaction) { toast("Sign in with Google to react 💛"); return; }
    if (reactState.pending[k] !== undefined) return;
    var want = !isReacted(k), uid = B.user.uid;
    var i = bk.indexOf("/"), pid = i < 0 ? bk : bk.slice(0, i), rid = i < 0 ? null : bk.slice(i + 1);
    function cache(v) {
      if (store.reactedLiveUid !== uid) { store.reactedLive = {}; store.reactedLiveUid = uid; }
      if (v) store.reactedLive[k] = true; else delete store.reactedLive[k];
      save();
    }
    reactState.pending[k] = want; cache(want); patchReactions();
    if (want) { el.classList.remove("pop"); void el.offsetWidth; el.classList.add("pop"); }
    var done = false;
    B.setReaction(uid, pid, rid, r, want).then(function () {
      done = true; delete reactState.pending[k]; patchReactions();
    }, function (e) {
      if (done) return;
      delete reactState.pending[k]; cache(!want);
      if (reactState.mine) { if (want) delete reactState.mine[k]; else reactState.mine[k] = true; }
      patchReactions();
      failToast("save your reaction", null)(e);
    });
  }
  // Re-evaluated on every auth change: drop the old listener/flag first so a
  // signed-out or different user never sees the previous moderator's queue.
  // A failed check (e.g. rules not yet published) just means "not a moderator".
  function syncModerator(u) {
    var B = window.Backend;
    if (modState.unsub) { modState.unsub(); modState.unsub = null; }
    if (modState.unsubFb) { modState.unsubFb(); modState.unsubFb = null; }
    if (modState.unsubInv) { modState.unsubInv(); modState.unsubInv = null; }
    if (modState.unsubWl) { modState.unsubWl(); modState.unsubWl = null; }
    if (modState.unsubMem) { modState.unsubMem(); modState.unsubMem = null; }
    if (modState.unsubPro) { modState.unsubPro(); modState.unsubPro = null; }
    if (!u || (meet.key && meet.key.indexOf(u.uid + "|") !== 0)) stopMeetups();
    modState.isMod = false; modState.reports = []; modState.postCache = {}; modState.fetching = {}; modState.feedback = []; modState.invites = []; modState.waitlist = []; modState.members = {}; modState.profiles = {};
    if (!u || !B || !B.checkModerator) return;
    B.checkModerator(u.uid).then(function (isMod) {
      if (!isMod || !B.user || B.user.uid !== u.uid) return;
      modState.isMod = true;
      modState.unsub = B.listenReports(function (reps) {
        modState.reports = reps;
        var n = parseHash().name; if (n === "mod" || n === "me") rerender();
      }, failToast("load reports", null));
      if (B.listenFeedback) modState.unsubFb = B.listenFeedback(function (items) {
        modState.feedback = items;
        if (parseHash().name === "mod") rerender();
      }, function (e) { console.warn("MomSakhi: couldn't load feedback (rules not published yet?)", e); });
      if (B.listenInvites) modState.unsubInv = B.listenInvites(function (items) {
        modState.invites = items;
        if (parseHash().name === "mod") rerender();
      }, function (e) { console.warn("MomSakhi: couldn't load invite codes (rules not published yet?)", e); });
      if (B.listenWaitlist) modState.unsubWl = B.listenWaitlist(function (items) {
        modState.waitlist = items;
        if (parseHash().name === "mod") rerender();
      }, function(e) { console.warn("couldn't load waitlist", e); });
      if (B.listenMembers) modState.unsubMem = B.listenMembers(function (items) {
        modState.members = items;
        if (parseHash().name === "mod") rerender();
      }, function(e) { console.warn("couldn't load members", e); });
      if (B.listenProfiles) modState.unsubPro = B.listenProfiles(function (items) {
        modState.profiles = items;
        if (parseHash().name === "mod") rerender();
      }, function(e) { console.warn("couldn't load profiles", e); });
      var n2 = parseHash().name; if (n2 === "mod" || n2 === "me") rerender();
    }).catch(function (e) { console.warn("MomSakhi: moderator check failed (treated as not a moderator)", e); });
  }
  // keep: re-subscribe without blanking the feed already on screen (resumeFeed).
  function syncPosts(keep) {
    var B = window.Backend;
    if (B._unsubPosts) { B._unsubPosts(); B._unsubPosts = null; }
    live.postsDead = false;
    live.postsSig = null;
    if (!B.user || !hasAccess()) { B.posts = []; return; }
    if (!keep || !B.posts) B.posts = null;
    B._unsubPosts = B.listenPosts("all", function(posts) {
      live.retry = 0;
      var r = parseHash();
      var had = r.name === "q" && !!post(r.arg);
      var sig = contentSig(posts), same = sig === live.postsSig;
      live.postsSig = sig;
      B.posts = posts;
      keepFeed(posts);
      lookIfSeen(posts);
      // On #q only re-render when the post first shows up (direct link / just
      // posted); otherwise a feed update would wipe focus while she types a reply.
      // A reactions-only change (same sig) never re-renders: patchReactions().
      if ((r.name === "home" || r.name === "circle") && !same) rerender();
      else if (r.name === "q" && !had) rerender();
      else patchReactions();
    }, healListener("posts", "load posts"));
  }

  // A new version took over while this page still runs the old one: load it now if
  // she hasn't touched the screen yet, else when she next leaves the app. Never
  // while she is typing, has a sheet open or is on a screen with a draft.
  function reloadOnUpdate() {
    var sw = navigator.serviceWorker, touched = false, waiting = false;
    if (!sw.controller) return;  // first visit: this page is already the newest
    function tryReload() {
      var el = document.activeElement;
      if (!waiting || (touched && !document.hidden) || !$("#sheet").hidden || isSigningIn() || pendingSignInHandler) return;
      if (["home", "tips", "circle", "nearby", "meetups", "chats", "me"].indexOf(parseHash().name) < 0) return;
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      waiting = false;
      location.reload();
    }
    ["pointerdown", "keydown"].forEach(function (t) { document.addEventListener(t, function () { touched = true; }, true); });
    sw.addEventListener("controllerchange", function () { waiting = true; tryReload(); });
    document.addEventListener("visibilitychange", tryReload);
  }

  document.addEventListener("DOMContentLoaded", function () {
    var app = $("#app");
    app.addEventListener("click", onClick);
    app.addEventListener("input", onInput);
    document.addEventListener("keydown", onKey);
    window.addEventListener("online", reviveListeners);
    // Signed out in another tab: forget her here too, or the next save would write her back.
    window.addEventListener("storage", function (e) { if (e.key === STORE_KEY && !e.newValue) { store = freshStore(); dropDrafts(); } });
    document.addEventListener("visibilitychange", resumeFeed);
    window.addEventListener("pageshow", resumeFeed);
    window.addEventListener("focus", resumeFeed);
    $("#sheet-backdrop").addEventListener("click", closeSheet);
    window.addEventListener("hashchange", function () { 
      closeSheet(); 
      syncReplies();
      render(); 
    });
    showcase();
    // speed-fix: paint now from local state; Backend.ready re-renders when live.
    render();
    // Installable app: register the shell-only worker (relative URL + scope so it
    // works under /momsakhi/ on Pages and at / on localhost) and keep Chrome's
    // install prompt for the Home hint instead of its default mini-infobar.
    if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
      reloadOnUpdate();
      // A tapped notification while the app is open (firebase-messaging-sw.js).
      navigator.serviceWorker.addEventListener("message", function (e) {
        var h = e.data && e.data.openPost;
        if (validReturn(h)) go(h);
      });
      navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(function (e) {
        console.warn("MomSakhi: service worker not registered", e);
      });
    }
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      installPrompt = e;
      if (parseHash().name === "home" && !$("#install-hint")) rerender();
    });
    window.addEventListener("appinstalled", function () {
      installPrompt = null; installHintLive = false;
      var ih = $("#install-hint"); if (ih) ih.remove();
    });
    if (window.Backend && window.Backend.ready) {
      window.Backend.ready.then(function() {
        if (window.Backend.isReal) {
          // 2026-10-14: a mom who tapped the old demo phone path has
          // authMethod "phone" (and maybe onboarded via "I already have an
          // account") in localStorage. Real mode is Google-only: forget that
          // and send her back to the welcome screen. A Google profile, if she
          // has one, sets onboarded again in onAuth below.
          if (store.authMethod === "phone" || (store.verify && store.verify.phone)) {
            store.authMethod = null;
            store.verify = { google: !!(store.verify && store.verify.google), phone: false };
            if (!store.verify.google) store.onboarded = false;
            save();
            var at = parseHash().name;
            if (!store.onboarded && (at.indexOf("onboard/") === 0 || at === "home")) go("#welcome");
          }
          showcase();
          // Coming back from a signInWithRedirect fallback: finish sign-in here.
          var wasRedirectAttempt = isSigningIn();
          window.Backend.getRedirectResult().then(function (result) {
            try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
            if (result && result.user) return afterGoogleSignIn(result.user);
            if (wasRedirectAttempt && !window.Backend.user) {
              toast("Sign-in session didn't persist. Tap Continue with Google to sign in directly.");
            }
          }).catch(function (e) { handleSignInError(e, null); });
          window.Backend.onAuth(function(u) {
            window.Backend.user = u;
            authKnown = true;
            if (u) { claimStore(u); syncKept(); lookForTries(); } else { clearTimeout(kept.timer); kept = freshKept(null); }
            // Mirror the saved push choice so the Me toggle matches every device.
            if (u && window.Backend.getPushPref) window.Backend.getPushPref(u.uid).then(function (pp) {
              if (store.notifyNewPosts !== pp.notifyNewPosts || store.notifyReplies !== pp.notifyReplies) {
                store.notifyNewPosts = pp.notifyNewPosts; store.notifyReplies = pp.notifyReplies; save();
                if (parseHash().name === "me") rerender();
              }
            }).catch(function () {});
            if (u && pendingSignInHandler) {
              var handler = pendingSignInHandler;
              pendingSignInHandler = null;
              resetReactions();
              syncModerator(u);
              syncPosts();
              syncReplies();
              syncMarks();
              syncNearby();
              handler(u);
              return;
            }
            resetReactions();
            syncModerator(u);
            // Open beta (2026-10-14): accessFor() grants at once; kept so the
            // flow below is unchanged (a known uid skips the first render).
            // check, except for a uid we already know is a member (no gate flash).
            var cached = !!(u && store.memberUid === u.uid);
            if (!u) { access = freshAccess(); dropDrafts(!!store.memberUid); }
            if (!u || cached) { syncPosts(); syncReplies(); syncMarks(); syncNearby(); }
            if (!u) {
              try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
              render();
              return;
            }
            try { sessionStorage.removeItem("momsakhi_signing_in"); } catch (_) {}
            var curRoute = parseHash().name;
            if (curRoute === "welcome" && (store.onboarded || store.profile.city)) {
              goHome();
            } else if (curRoute !== "welcome" && !cached) {
              render();  // "Checking your invite…"
            }
            accessFor(u).then(function (ok) {
              if (window.Backend.user !== u) return;
              if (!ok) { syncPosts(); syncReplies(); syncMarks(); syncNearby(); render(); autoRedeem(); return; }
              if (!cached) { syncPosts(); syncReplies(); syncMarks(); syncNearby(); }
              window.Backend.getProfile(u.uid).then(function(p) {
                if (p) {
                  applyProfile(p);
                  store.onboarded = true;
                  save();
                  var at = parseHash().name;
                  if (at === "welcome" || !at) {
                    goHome();
                    return;
                  }
                } else {
                  var at2 = parseHash().name;
                  if (at2 === "q") rememberReturn(location.hash);
                  if (at2 === "welcome" || at2 === "q" || !at2) {
                    go("#onboard/city");
                    return;
                  }
                }
                render();
              }).catch(function (e) {
                failToast("load your profile", null)(e);
                var at3 = parseHash().name;
                if (at3 === "welcome" || !at3) go("#onboard/city");
                else render();
              });
            });
          });
        } else {
          showDemoLabel();
          render();
        }
      });
    } else {
      showDemoLabel();
      render();
    }
  });

    document.addEventListener("change", function (e) {
    if (e.target.id === "safety-country-select") {
      store.safetyCountry = e.target.value;
      save();
      render();
    }
    if (e.target.id === "ask-photo-input" && e.target.files && e.target.files[0]) {
      handlePhotoSelect(e.target.files[0]);
    }
  });

// Exposed for tests/screenshot tooling only.
  window.AANGAN = { kindnessScan: kindnessScan, softenText: softenText, reset: function () { localStorage.removeItem(STORE_KEY); },
    syncModerator: syncModerator, V: V, postType: postType, isRealMode: isRealMode, cleanCity: cleanCity, cityKey: cityKey, saveCity: saveCity,
    cleanNick: cleanNick, saveNickname: saveNickname, nickname: function () { return store.profile.nickname; },
    inAppBrowser: inAppBrowser, isWebviewAuthError: isWebviewAuthError, appLink: appLink, chromeIntentUrl: chromeIntentUrl,
    showSignInBlocked: showSignInBlocked, signInFailMessage: signInFailMessage, handleSignInError: handleSignInError,
    newInviteCode: newInviteCode, normalizeInviteCode: normalizeInviteCode, extractInvite: extractInvite,
    inviteStatus: inviteStatus, inviteLink: inviteLink, pendingInvite: pendingInvite, gateOn: gateOn,
    INVITE_LINK: INVITE_LINK, INVITE_ERR: INVITE_ERR, _access: function () { return access; }, _modState: modState,
    city: function () { return store.city; } };
})();
