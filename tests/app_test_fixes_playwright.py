"""Headless check of the 2026-11-29 app-test fixes, in REAL mode against an
in-memory Firebase (tests/fake_firebase.js served in place of the gstatic modules;
no network, no real accounts). The real app.js and backend.js run unchanged.
  1. push: getToken runs only after firebase-messaging-sw.js is ACTIVE
  2. "Delete post" removes the post (and its anon author record) from Firestore
  3. the reply menu has "Delete reply" for the author, and it deletes the reply
  4. Me says "Signed in with Google" for a Google user; demo leftovers are wiped
  5. question posts carry a share button
Run: python tests/app_test_fixes_playwright.py [shots_dir]   (exit 1 on failure)
     MS_BACKEND=<path to an older backend.js> runs step 1 against it (expect FAIL).
"""
import json, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
from playwright.sync_api import sync_playwright
from screenshots import _free_port, _serve

HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "screenshots", "app-test-fixes")
FAKE = open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8").read()
OLD_BACKEND = os.environ.get("MS_BACKEND")
NOW = 1764400000000
SEED = {
    "members/u1": {"uid": "u1"},
    "profiles/u1": {"nickname": "Asha", "city": "Pune", "stages": ["Toddler"], "langs": ["English"]},
    "posts/q1": {"uid": "u1", "author": "Asha", "anon": False, "circle": "toddlers", "intent": "advice",
                 "title": "Toddler won't nap, what worked for you?", "body": "Two years old, fights every nap.", "hue": "teal", "createdAt": NOW, "replyCount": 1},
    "posts/q1/replies/r1": {"uid": "u1", "author": "Asha", "anon": False, "body": "TEST REPLY to delete", "hue": "teal", "createdAt": NOW + 1},
    "posts/q2": {"anon": True, "author": None, "circle": "toddlers", "intent": "advice",
                 "title": "TEST POST to delete (anon)", "body": "please ignore", "hue": "teal", "createdAt": NOW - 1, "replyCount": 0},
    "postAuthors/q2": {"uid": "u1", "createdAt": NOW},
}
USER = {"uid": "u1", "email": "asha@example.invalid", "displayName": "Asha", "phoneNumber": None,
        "providerData": [{"providerId": "google.com"}]}
# A device that used the demo before the live site: SunnyMom, "phone", made-up posts.
DEMO = {"onboarded": True, "memberUid": "u1", "city": "Pune", "authMethod": "phone", "verify": {"phone": True, "google": False},
        "profile": {"nickname": "Asha", "fullName": "", "email": "", "anonByDefault": True, "stages": ["Toddler"], "langs": ["English"]},
        "posts": [{"id": "demo1", "title": "DEMO LEFTOVER"}], "answers": {"p1": [{"id": "a9", "body": "demo"}]},
        "myAnon": {"q2": True}, "chats": {"m1": [{"t": "hi"}]}}
INIT = ("window.__fs = { docs: %s, listeners: [], user: %s };"
        "localStorage.setItem('aangan.demo.v1', %s);"
        "window.__shared = []; navigator.share = function (d) { window.__shared.push(d); return Promise.resolve(); };"
        ) % (json.dumps(SEED), json.dumps(USER), json.dumps(json.dumps(DEMO)))

results = {}
def check(name, ok, detail=""):
    results[name] = ok
    print(("PASS " if ok else "FAIL ") + name + (" -- " + detail if detail else ""))

def main():
    os.makedirs(SHOTS, exist_ok=True)
    port = _free_port(); httpd = _serve(port); base = "http://127.0.0.1:%d/index.html" % port
    errors = []
    try:
        with sync_playwright() as pw:
            br = pw.chromium.launch()
            ctx = br.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
            ctx.grant_permissions(["notifications"], origin="http://127.0.0.1:%d" % port)
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            ctx.route("**/firebase-config.js*", lambda r: r.fulfill(body="window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};", content_type="application/javascript"))
            if OLD_BACKEND:
                old = open(OLD_BACKEND, encoding="utf-8").read()
                ctx.route("**/backend.js*", lambda r: r.fulfill(body=old, content_type="application/javascript"))
            # The push worker imports the compat SDK from gstatic; serve no-op stand-ins.
            ctx.route("**/firebase-messaging-sw.js*", lambda r: r.fulfill(body="self.addEventListener('install', function(e){ e.waitUntil(new Promise(function(r){ setTimeout(r, 300); })); });", content_type="application/javascript"))
            ctx.add_init_script(INIT)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            fs = lambda p: page.evaluate("(p) => window.__fs.docs[p] === undefined ? null : window.__fs.docs[p]", p)

            # 4. Me page: provider + demo data wiped
            page.goto(base + "#me")
            page.locator("#me-signin-method").wait_for()
            page.wait_for_function("document.querySelector('#me-signin-method').textContent.indexOf('Google') >= 0", timeout=8000)
            label = page.inner_text("#me-signin-method")
            stored = page.evaluate("JSON.parse(localStorage.getItem('aangan.demo.v1'))")
            page.screenshot(path=os.path.join(SHOTS, "4-me-signed-in-with-google.png"))
            check("4 Me shows real provider", "Signed in with Google" in label and "phone" not in label, label)
            check("4 demo data cleared", stored["posts"] == [] and stored["answers"] == {} and stored["chats"] == {} and stored["authMethod"] is None
                  and stored["verify"] == {"phone": False, "google": False} and stored["myAnon"] == {"q2": True},
                  json.dumps({k: stored[k] for k in ("posts", "answers", "chats", "authMethod", "verify")}))

            # 1. push toggle -> token saved only once the FCM worker is active
            page.locator("#set-push").click()
            page.wait_for_function("(window.__fs.docs['users/u1'] || {}).fcmTokens || document.querySelector('#toast') && /couldn|Couldn|fail|blocked/i.test(document.querySelector('#toast').textContent)", timeout=15000)
            page.wait_for_timeout(300)
            u = fs("users/u1") or {}
            page.screenshot(path=os.path.join(SHOTS, "1-push-on-after-sw-active.png"))
            check("1 push token after SW active", bool(u.get("fcmTokens")) and u.get("notifyNewPosts") is True, json.dumps(u))

            # 5. share button on a question post
            page.goto(base + "#home"); page.reload()
            btn = page.locator('[data-act="share-post"][data-id="q1"]').first
            btn.wait_for(timeout=8000)
            btn.scroll_into_view_if_needed()
            page.screenshot(path=os.path.join(SHOTS, "5-share-on-question.png"))
            btn.click(); page.wait_for_timeout(200)
            shared = page.evaluate("window.__shared")
            check("5 question post has share", len(shared) == 1 and shared[0]["url"].endswith("#q/q1") and "Toddler" not in shared[0]["text"], json.dumps(shared))

            # 3. reply menu -> Delete reply
            page.goto(base + "#q/q1")
            page.locator('[data-act="answer-menu"][data-id="r1"]').click()
            page.locator("#answer-delete").wait_for()
            page.screenshot(path=os.path.join(SHOTS, "3a-reply-menu-delete.png"))
            page.once("dialog", lambda d: d.accept())
            page.locator("#answer-delete").click()
            page.wait_for_function("window.__fs.docs['posts/q1/replies/r1'] === undefined", timeout=5000)
            page.wait_for_timeout(300)
            page.screenshot(path=os.path.join(SHOTS, "3b-reply-deleted.png"))
            check("3 reply deleted in Firestore", fs("posts/q1/replies/r1") is None and "TEST REPLY to delete" not in page.inner_text("#screen"))

            # 2. anon post -> Delete post
            page.goto(base + "#q/q2")
            page.locator('[data-act="post-menu"][data-id="q2"]').first.click()
            page.locator('[data-act="post-delete"]').wait_for()
            page.screenshot(path=os.path.join(SHOTS, "2a-post-menu-delete.png"))
            page.once("dialog", lambda d: d.accept())
            page.locator('[data-act="post-delete"]').click()
            page.wait_for_function("location.hash === '#home'", timeout=5000)
            page.wait_for_timeout(300)
            page.screenshot(path=os.path.join(SHOTS, "2b-post-deleted-home.png"))
            check("2 post + author record deleted", fs("posts/q2") is None and fs("postAuthors/q2") is None and "TEST POST to delete" not in page.inner_text("#screen"),
                  json.dumps(page.evaluate("window.__fs.log || []")))
            br.close()
    finally:
        httpd.shutdown()
    check("no page errors", not errors, "; ".join(errors))
    return 0 if all(results.values()) else 1

if __name__ == "__main__":
    sys.exit(main())
