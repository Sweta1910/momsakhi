"""Headless check, against the in-memory Firebase: saved posts stay on screen until the
live ones arrive, and a new version replaces the old one without a manual reopen even
when the server lets browsers keep files for 10 minutes. Every post is invented.
Run: python tests/update_and_feed_playwright.py   (exit 1 on failure)
"""
import http.server
import json
import os
import re
import shutil
import sys
import tempfile
import threading

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
FAKE = open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8").read()
USER = {"uid": "u1", "email": "test@example.invalid", "displayName": "Test", "phoneNumber": None,
        "providerData": [{"providerId": "google.com"}]}
STORE = {"onboarded": True, "memberUid": "u1", "city": "Pune", "blocked": [],
         "profile": {"nickname": "TestSparrow", "stages": ["Toddler"], "langs": ["English"], "anonByDefault": True}}
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (" -- " + str(detail) if detail and not ok else ""), flush=True)


def post(n, photo=None):
    p = {"title": "Saved post %d" % n, "body": "Body", "author": "TestMango", "uid": "m1", "circle": "newborn",
         "intent": "advice", "anon": False, "createdAt": 1700000000000 + n, "replyCount": 0}
    return dict(p, photo=photo) if photo else p


def main():
    root = tempfile.mkdtemp()
    for f in ("index.html", "sw.js", "app.js", "backend.js", "data.js", "styles.css", "manifest.webmanifest"):
        shutil.copy(os.path.join(APP, f), root)
    for d in ("icons", "privacy"):
        shutil.copytree(os.path.join(APP, d), os.path.join(root, d))
    with open(os.path.join(root, "firebase-config.js"), "w") as fh:
        fh.write("window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};")

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a):
            super().__init__(*a, directory=root)

        def end_headers(self):
            self.send_header("Cache-Control", "max-age=600")
            super().end_headers()

        def log_message(self, *a):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d/" % srv.server_port

    def deploy(version, mark):
        for f in ("index.html", "sw.js"):
            path = os.path.join(root, f)
            t = open(path, encoding="utf-8").read()
            old = re.search(r'VERSION = "([^"]+)"|app\.js\?v=([^"]+)"', t)
            t = t.replace(old.group(1) or old.group(2), version)
            open(path, "w", encoding="utf-8").write(t)
        with open(os.path.join(root, "app.js"), "a", encoding="utf-8") as fh:
            fh.write("\nwindow.__mark = '%s';" % mark)

    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def context(saved=None, hold=False, user=USER, docs=None, **kw):
            ctx = br.new_context(viewport={"width": 390, "height": 844}, **kw)
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(
                body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            seed = {"profiles/u1": {"nickname": "TestSparrow", "city": "Pune", "stages": ["Toddler"], "langs": ["English"]}}
            seed.update(docs or {})
            js = "window.__fs = {docs: %s, listeners: [], user: %s};" % (json.dumps(seed), json.dumps(user))
            js += "if (!localStorage.getItem('aangan.demo.v1')) localStorage.setItem('aangan.demo.v1', %s);" % json.dumps(json.dumps(STORE))
            if saved is not None:
                js += "if (!localStorage.getItem('momsakhi.feed.v1')) localStorage.setItem('momsakhi.feed.v1', %s);" % json.dumps(json.dumps(saved))
            if hold == "auth":  # Firebase is ready but has not said who is signed in
                js += ("document.addEventListener('DOMContentLoaded', () => Backend.ready.then(() => {"
                       "Backend.onAuth = () => { window.__waiting = true; }; }), {capture: true});")
            elif hold:  # Firebase is ready but the first live posts have not arrived
                js += ("document.addEventListener('DOMContentLoaded', () => Backend.ready.then(() => { const real = Backend.listenPosts;"
                       "Backend.listenPosts = (c, cb, e) => { window.__go = () => real(c, cb, e); return () => {}; }; }), {capture: true});")
            ctx.add_init_script(js)
            return ctx

        saved = [dict(post(1), id="p1")]
        live = {"posts/p2": post(2)}
        ctx = context(saved, hold=True, docs=live, service_workers="block")
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("!!window.__go")
        p.wait_for_timeout(300)
        t = p.inner_text("#screen")
        check("saved posts stay up while the live ones load", "Saved post 1" in t and "Loading posts" not in t, t[-200:])
        p.evaluate("location.hash = '#q/p1'")
        p.wait_for_timeout(200)
        check("a saved post opens while the live ones load", "Saved post 1" in p.inner_text("#screen"), p.inner_text("#screen")[:200])
        p.evaluate("location.hash = '#home'")
        p.evaluate("window.__go()")
        p.wait_for_function("document.querySelector('#screen').innerText.includes('Saved post 2')")
        check("live posts then replace them", "Saved post 1" not in p.inner_text("#screen"))
        ctx.close()

        ctx = context(saved, hold="auth", docs=live, service_workers="block")
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("window.__waiting === true")
        p.evaluate("location.hash = '#me'")
        p.wait_for_timeout(200)
        p.evaluate("location.hash = '#home'")
        p.wait_for_timeout(300)
        t = p.inner_text("#screen")
        check("saved posts stay up while sign-in is being checked", "Saved post 1" in t and "0 posts" not in t, t[-200:])
        ctx.close()

        ctx = context(None, hold=True, docs=live, service_workers="block")
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("!!window.__go")
        p.wait_for_timeout(300)
        check("nothing saved yet: says it is loading", "Loading posts" in p.inner_text("#screen"))
        ctx.close()

        ctx = context(saved, user=None, docs=live, service_workers="block")
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("Backend.isReal && Array.isArray(Backend.posts)")
        p.wait_for_timeout(300)
        check("signed out: saved posts are not shown", "Saved post 1" not in p.inner_text("#screen"))
        ctx.close()

        big = {"posts/b%d" % n: post(n, "data:image/jpeg;base64," + "A" * 300000) for n in range(1, 31)}
        ctx = context(None, docs=big, service_workers="block")
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("(Backend.posts || []).length === 30")
        p.wait_for_timeout(300)
        got = p.evaluate("(() => { const s = localStorage.getItem('momsakhi.feed.v1') || '[]', a = JSON.parse(s); return [a.length, s.length, a.filter(x => x.photo).length]; })()")
        check("30 posts with big photos are still saved, within bounds", got[0] == 30 and got[1] < 1600000 and got[2] >= 3, got)
        ctx.close()

        # Update: first visit installs, a later deploy must appear by itself.
        ctx = context(saved, docs=live)
        p = ctx.new_page()
        p.goto(base + "#home")
        p.wait_for_function("navigator.serviceWorker.controller")
        p.close()
        deploy("test0002", "two")
        p = ctx.new_page()
        p.goto(base + "#home")
        try:
            p.wait_for_function("window.__mark === 'two'", timeout=10000)
            ok = True
        except Exception:
            ok = False
        check("a new version shows on the first open", ok, p.evaluate("[...document.scripts].map(s => s.src).join()"))
        p.wait_for_timeout(1500)
        check("... and settles, no reload loop", p.evaluate("performance.now()") > 1200)
        p.close()

        p = ctx.new_page()
        p.goto(base + "#ask")
        p.wait_for_selector("textarea")
        p.fill("textarea", "half written")
        deploy("test0003", "three")
        p.evaluate("navigator.serviceWorker.getRegistration().then(r => r.update())")
        p.wait_for_function("caches.keys().then(k => k.length === 1 && k[0].endsWith('test0003'))")
        p.wait_for_timeout(1500)
        check("a post being written is not reloaded away", p.input_value("textarea") == "half written")
        br.close()
    srv.shutdown()
    shutil.rmtree(root)
    print("RESULT: %s %d/%d" % ("PASS" if all(results) else "FAIL", sum(results), len(results)))
    sys.exit(0 if all(results) else 1)


if __name__ == "__main__":
    main()
