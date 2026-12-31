"""Signing out leaves nothing that says who wrote an anonymous post, also with a second tab open.

The real app.js and backend.js in a headless page, on the in-memory Firebase of
tests/fake_firebase.js. No emulator, no network, a few seconds. Exit 1 on a failure.

  python tests/signout_tabs_check.py [APP_JS]     APP_JS: another app.js to test (default: this checkout's)
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
from playwright.sync_api import sync_playwright  # noqa: E402
from screenshots import _free_port, _serve  # noqa: E402

with open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8") as fh:
    FAKE = fh.read()
with open(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "app.js"), encoding="utf-8") as fh:
    APP = fh.read()
STORE, TRIES = "aangan.demo.v1", "momsakhi.tries.v1"
UID, MAIL, WORDS = "uidOfAsha0000000000000000001", "asha@example.invalid", "Words she never sent"
ANON_POST, ANON_REPLY = "anonPost000000000001", "anonReply00000000001"
USER = {"uid": UID, "email": MAIL, "displayName": "Test", "providerData": [{"providerId": "google.com"}]}
DOCS = {"profiles/" + UID: {"nickname": "MangoAsha", "city": "Pune", "stages": ["Toddler"], "langs": ["English"]},
        "posts/open0000000000000001": {"uid": "x", "author": "Other", "anon": False, "title": "T", "body": "b", "replyCount": 0, "createdAt": 1}}
HERS = {"onboarded": True, "memberUid": UID, "city": "Pune", "myAnon": {ANON_POST: True, "open0000000000000001_" + ANON_REPLY: True},
        "profile": {"nickname": "MangoAsha", "email": MAIL, "stages": ["Toddler"], "langs": ["English"], "anonByDefault": True},
        "drafts": {"ask": {"circle": None, "title": WORDS, "body": "b", "anon": True, "intent": None, "photo": None, "id": None, "sig": None}}}
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else " -- " + str(detail)[:400]))


def her_hash():
    h = 0
    for ch in UID:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    return "%d:%d" % (len(UID), h - (1 << 32) if h >> 31 else h)


def main():
    port = _free_port()
    httpd = _serve(port)
    base = "http://127.0.0.1:%d/" % port
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def phone(tries=(), user=USER, store=HERS):
            ctx = br.new_context(service_workers="block")
            ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(
                body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            ctx.route("**/firebase-config.js*", lambda r: r.fulfill(
                body="window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};", content_type="application/javascript"))
            ctx.route("**/app.js*", lambda r: r.fulfill(body=APP, content_type="application/javascript"))
            ctx.add_init_script("window.__fs = {docs: %s, listeners: [], user: %s};" % (json.dumps(DOCS), json.dumps(user)))
            seed = ctx.new_page()
            seed.goto(base + "robots.txt")
            seed.evaluate("(all) => all.forEach(([k, v]) => localStorage.setItem(k, v))", [[STORE, json.dumps(store)], [TRIES, json.dumps(list(tries))]])
            seed.close()
            return ctx

        def tab(ctx, signed_in=True):
            page = ctx.new_page()
            page.set_default_timeout(5000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(base + "index.html#home")
            page.wait_for_function("window.Backend && Backend.isReal && " + ("Backend.user && Backend.posts && Backend.posts.length" if signed_in else "document.querySelector('#google-signin')"))
            page.wait_for_timeout(200)
            return page

        def found(page, *what):
            kept = page.evaluate("JSON.stringify(Object.entries(localStorage).concat(Object.entries(sessionStorage)))")
            return [w for w in what if w in kept]

        ends = "() => { __fs.user = null; __fs.authCbs.forEach((f) => f(null)); }"  # Firebase tells this tab: no user
        traces = (UID, her_hash(), "memberUid", ANON_POST, ANON_REPLY, MAIL, WORDS)

        # (a) Her store is already gone when this tab hears it.
        ctx = phone()
        b = tab(ctx)
        before = found(b, *traces)
        b.evaluate("(k) => localStorage.removeItem(k)", STORE)
        b.evaluate(ends)
        b.wait_for_timeout(200)
        left = found(b, *traces)
        check("(a) store removed by another tab, then this one is signed out: nothing of hers is written back", len(before) == 6 and not left, (before, left))
        ctx.close()

        # The same with two real tabs and her tap on Sign out; the second hears it first, or last.
        for first in (False, True):
            ctx = phone()
            b, a = tab(ctx), tab(ctx)
            if first:
                b.evaluate(ends)
            a.evaluate("location.hash = '#me'")
            a.click("#sign-out")
            a.locator("#google-signin").wait_for()
            if not first:
                b.evaluate(ends)
            b.evaluate("location.hash = '#safety'")
            b.select_option("#safety-country-select", index=1)  # any later save in that tab
            b.wait_for_timeout(200)
            left = found(b, *traces)
            check("(a) two tabs, Sign out tapped in one, the other hears it %s: nothing of hers is written back" % ("first" if first else "last"), not left, left)
            ctx.close()

        # Another mom has signed in meanwhile: her store is not touched.
        ctx = phone()
        b = tab(ctx)
        other = json.dumps({"memberUid": "uidOfChitra", "myAnon": {"hers": True}, "drafts": {}})
        b.evaluate("([k, v]) => localStorage.setItem(k, v)", [STORE, other])
        b.evaluate(ends)
        b.wait_for_timeout(200)
        check("(a) another mom's store is there by then: it stays as it is", b.evaluate("(k) => localStorage[k]", STORE) == other, found(b, *traces))
        ctx.close()

        # (b) Opening the app after more than a week.
        def tried(name, anon, days, **kw):
            return dict({"id": name, "pid": None, "anon": anon, "who": her_hash(), "at": int(time.time() * 1000) - days * 86400000}, **kw)
        ctx = phone([tried("oldNamed", False, 9), tried("oldAnon", True, 9), tried("oldNamedSure", False, 9, ok=True), tried("oldAnonSure", True, 9, ok=True), tried("newNamed", False, 2)], None, {})
        b = tab(ctx, False)
        kept = b.evaluate("(k) => JSON.parse(localStorage[k]).map((t) => t.id)", TRIES)
        check("(b) at launch an old named try nobody has looked up stays; old anonymous and old confirmed ones go", kept == ["oldNamed", "newNamed"], kept)
        ctx.close()

        # (c) The session ends by itself, while open or while closed.
        for how in ("while the app is open", "while it is closed"):
            is_open = how.endswith("open")
            ctx = phone([tried("anonTry0000000000001", True, 1)], USER if is_open else None)
            b = tab(ctx, is_open)
            if is_open:
                b.evaluate(ends)
                b.wait_for_timeout(200)
            left = found(b, ANON_POST, ANON_REPLY, "anonTry0000000000001", her_hash())
            check("(c) the session ends by itself %s: no anonymous post or reply id is left, her unsent words are" % how, not left and found(b, WORDS), (left, found(b, WORDS)))
            ctx.close()

        # A draft from her other tab isn't lost when a tab without one hears it.
        ctx = phone(store=dict(HERS, drafts={}))
        b = tab(ctx)
        b.evaluate("([k, v]) => localStorage.setItem(k, v)", [STORE, json.dumps(HERS)])
        b.evaluate(ends)
        b.wait_for_timeout(200)
        left = found(b, ANON_POST, ANON_REPLY)
        check("(c) ... also when the words were typed in another tab", not left and found(b, WORDS), (left, found(b, WORDS)))
        ctx.close()
        br.close()
    httpd.shutdown()
    check("no page errors", not errors, errors)
    print("%d passed, %d failed" % (results.count(True), results.count(False)))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
