// In-memory stand-in for the three Firebase v10 ES modules backend.js imports
// (app, auth, firestore) plus firebase-messaging, served by page.route in
// tests/app_test_fixes_playwright.py. One module text exports everything; each
// gstatic URL gets the same text. State lives on window.__fs so the test can
// seed and inspect "Firestore". Only the calls backend.js makes are modelled.
const W = window;
const S = W.__fs = W.__fs || { docs: {}, listeners: [], user: null };
export function initializeApp(c) { return { options: c }; }
export function getAuth() { return { currentUser: S.user }; }
export function connectAuthEmulator() {}
export function connectFirestoreEmulator() {}
export function getRedirectResult() { return Promise.resolve(null); }
export function onAuthStateChanged(a, cb) { S.authCbs = (S.authCbs || []).concat([cb]); setTimeout(() => cb(S.user), 0); return () => {}; }
export function signInWithPopup() { return Promise.reject(new Error("no popups in tests")); }
export function signInWithRedirect() { return Promise.reject(new Error("no redirect in tests")); }
export function signOut() { S.user = null; (S.authCbs || []).forEach((f) => f(null)); return Promise.resolve(); }
export class GoogleAuthProvider { setCustomParameters() {} }
export function getFirestore() { return {}; }
export function initializeFirestore() { return {}; }
const join = (parts) => parts.join("/").split("/").filter(Boolean).join("/");
// doc(collection) with no id makes a new 20-character id, as Firestore does.
export function doc(db, ...p) {
  if (db && db.path) p = [db.path].concat(p.length ? p : [("auto" + Math.random().toString(36).slice(2) + "0".repeat(20)).slice(0, 20)]);
  return { kind: "doc", path: join(p), id: join(p).split("/").pop() };
}
export function collection(db, ...p) { if (db && db.path) p = [db.path].concat(p); return { kind: "col", path: join(p) }; }
export function query(c, ...cons) { return { kind: "col", path: c.path, cons }; }
export function where(f, op, v) { return { where: [f, op, v] }; }
export function orderBy(f, dir) { return { orderBy: [f, dir === "desc" ? -1 : 1] }; }
export function limit() { return {}; }
export function serverTimestamp() { return Date.now(); }
export function increment(n) { return { __inc: n }; }
export function arrayUnion(...v) { return { __union: v }; }
export function arrayRemove(...v) { return { __remove: v }; }
export const Timestamp = { fromMillis: (ms) => ({ toMillis: () => ms }) };
function snapOf(path) {
  const data = S.docs[path];
  return { metadata: { fromCache: false }, id: path.split("/").pop(), ref: doc(null, path), exists: () => data !== undefined, data: () => data && Object.assign({}, data) };
}
function colSnap(q) {
  const pre = q.path + "/", n = q.path.split("/").length + 1;
  let paths = Object.keys(S.docs).filter((k) => k.startsWith(pre) && k.split("/").length === n);
  const num = (v) => (v && v.toMillis ? v.toMillis() : v || 0);
  (q.cons || []).forEach((c) => {
    if (c.where) paths = paths.filter((k) => { const v = S.docs[k][c.where[0]]; return c.where[1] === "array-contains" ? (v || []).includes(c.where[2]) : v === c.where[2]; });
    if (c.orderBy) paths.sort((a, b) => c.orderBy[1] * (num(S.docs[a][c.orderBy[0]]) - num(S.docs[b][c.orderBy[0]])));
  });
  const docs = paths.map(snapOf);
  return { metadata: { fromCache: false }, docs, size: docs.length, forEach: (f) => docs.forEach(f) };
}
function fire() { S.listeners.forEach((l) => l()); }
function apply(path, data, merge) {
  const cur = merge ? Object.assign({}, S.docs[path] || {}) : {};
  Object.keys(data).forEach((k) => {
    const v = data[k];
    if (v && v.__inc !== undefined) cur[k] = (cur[k] || 0) + v.__inc;
    else if (k.indexOf(".") > 0) { const [a, b] = k.split("."); cur[a] = Object.assign({}, cur[a]); cur[a][b] = (cur[a][b] || 0) + (v.__inc || 0); }
    else cur[k] = v;
  });
  S.docs[path] = cur;
}
const later = (f) => new Promise((r) => setTimeout(() => r(f()), 5));
export function getDoc(r) { return later(() => snapOf(r.path)); }
export function getDocs(q) { return later(() => colSnap(q)); }
export function setDoc(r, d, o) { return later(() => { apply(r.path, d, o && o.merge); fire(); }); }
export function updateDoc(r, d) { return later(() => { apply(r.path, d, true); fire(); }); }
export function deleteDoc(r) { return later(() => { delete S.docs[r.path]; fire(); }); }
let auto = 0;
export function addDoc(c, d) { const id = "auto" + (++auto); return later(() => { apply(c.path + "/" + id, d); fire(); return doc(null, c.path, id); }); }
export function writeBatch() {
  const ops = [];
  const b = {
    set: (r, d, o) => { ops.push(() => apply(r.path, d, o && o.merge)); return b; },
    update: (r, d) => { ops.push(() => apply(r.path, d, true)); return b; },
    delete: (r) => { ops.push(() => { S.log = (S.log || []).concat(["delete " + r.path]); delete S.docs[r.path]; }); return b; },
    commit: () => later(() => { ops.forEach((f) => f()); fire(); }),
  };
  return b;
}
// S.failWrites = "<code>" makes transactions fail the way a denied/offline one does.
export function runTransaction(db, fn) {
  if (S.failWrites) return Promise.reject(Object.assign(new Error(S.failWrites), { code: S.failWrites }));
  const b = writeBatch(), tx = { get: (r) => getDoc(r), set: (r, d, o) => { b.set(r, d, o); return tx; }, update: (r, d) => { b.update(r, d); return tx; }, delete: (r) => { b.delete(r); return tx; } };
  return Promise.resolve(fn(tx)).then((v) => b.commit().then(() => v));
}
export function onSnapshot(r, opts, cb) {
  if (typeof opts === "function") cb = opts;
  const l = () => cb(r.kind === "doc" ? snapOf(r.path) : colSnap(r));
  S.listeners.push(l); setTimeout(l, 0);
  return () => { S.listeners = S.listeners.filter((x) => x !== l); };
}
// firebase-messaging: getToken insists on an ACTIVE worker, like the real SDK.
export function getMessaging() { return {}; }
export function getToken(m, opts) {
  const reg = opts && opts.serviceWorkerRegistration;
  if (!reg || !reg.active) return Promise.reject(new Error("Subscription failed - no active Service Worker"));
  return Promise.resolve("tok-" + reg.scope.split("/").filter(Boolean).pop());
}
export function deleteToken() { return Promise.resolve(true); }
