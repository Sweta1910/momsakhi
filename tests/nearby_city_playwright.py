"""Headless check of the city-only Nearby tab, in REAL mode against the in-memory
Firebase (tests/fake_firebase.js); the real app.js and backend.js run unchanged.
Every mom here is invented. firestore.rules are NOT exercised by this file, see
tests/nearby_rules_emulator.py.
Run: python tests/nearby_city_playwright.py [shots_dir]   (exit 1 on failure)
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
from playwright.sync_api import sync_playwright  # noqa: E402
from screenshots import _free_port, _serve  # noqa: E402

SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
with open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8") as fh:
    FAKE = fh.read()
ME = "nearby/u1"
USER = {"uid": "u1", "email": "test@example.invalid", "displayName": "Test", "phoneNumber": None,
        "providerData": [{"providerId": "google.com"}]}


def entry(nick, city, key):
    return {"nickname": nick, "city": city, "cityKey": key, "createdAt": 1}


MOMS = {
    "nearby/m1": entry("TestMango", "Sunnyvale", "sunnyvale"),
    "nearby/m2": entry("TestTulip", "sunnyvale", "sunnyvale"),
    "nearby/m3": entry("TestPebble", "SUNNYVALE", "sunnyvale"),
    "nearby/m4": entry("TestFaraway", "Pune", "pune"),
}
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + (" -- " + str(detail) if detail and not ok else ""))


def main():
    port = _free_port()
    httpd = _serve(port)
    base = "http://127.0.0.1:%d/index.html" % port
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def boot(docs, city="Sunnyvale", blocked=()):
            ctx = br.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, service_workers="block")
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(
                body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            ctx.route("**/firebase-config.js*", lambda r: r.fulfill(
                body="window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};", content_type="application/javascript"))
            seed = dict(docs)
            seed["profiles/u1"] = {"nickname": "TestSparrow", "city": city, "stages": ["Toddler"], "langs": ["English"]}
            store = {"onboarded": True, "memberUid": "u1", "city": city, "blocked": list(blocked),
                     "profile": {"nickname": "TestSparrow", "stages": ["Toddler"], "langs": ["English"], "anonByDefault": True}}
            ctx.add_init_script("window.__fs = {docs: %s, listeners: [], user: %s}; localStorage.setItem('aangan.demo.v1', %s);"
                                % (json.dumps(seed), json.dumps(USER), json.dumps(json.dumps(store))))
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(base + "#nearby")
            page.wait_for_selector("#nearby-toggle, #city-gate")
            page.wait_for_timeout(200)
            return page

        def doc(page, path=ME):
            return page.evaluate("(p) => window.__fs.docs[p] || null", path)

        def state(page):
            return page.get_attribute("#nearby-toggle", "aria-checked")

        def text(page):
            return page.inner_text("#screen")

        def tap(page):
            page.click("#nearby-toggle")
            page.wait_for_timeout(200)

        def shot(page, name):
            if SHOTS:
                os.makedirs(SHOTS, exist_ok=True)
                page.wait_for_timeout(3000)  # let the toast go
                page.screenshot(path=os.path.join(SHOTS, name))

        def set_city(page, value):
            page.click("#change-city")
            page.fill("#sheet-city", value)
            page.click("#sheet-city-save")
            page.wait_for_timeout(200)

        # Off by default, no list before opting in, then opt in
        p = boot(MOMS, city="  sunnyVALE ")
        check("off by default", state(p) == "false" and doc(p) is None)
        check("no moms listed before opting in", "TestMango" not in text(p))
        check("says what others see", "nickname and city only" in text(p) and "exact location" in text(p))
        p.close()
        p = boot(MOMS)
        shot(p, "optin.png")
        tap(p)
        mine = doc(p) or {}
        check("opt in stores the four fields only", sorted(mine) == ["city", "cityKey", "createdAt", "nickname"], mine)
        check("entry holds nickname and city", mine.get("nickname") == "TestSparrow" and mine.get("city") == "Sunnyvale", mine)
        check("switch is on", state(p) == "true" and p.is_enabled("#nearby-toggle"))
        names = p.locator("article.mom b").all_inner_texts()
        check("same city shown whatever the case, not other cities, not herself", names == ["TestMango", "TestPebble", "TestTulip"], names)
        check("say hi on each listed mom only; no demo say-hi, map or distance", p.locator('[data-act="hi"]').count() == 3
              and p.locator('[data-act="say-hi"], .map-card').count() == 0 and "km" not in text(p))
        shot(p, "list.png")

        # Live: someone leaves
        p.evaluate("() => { delete window.__fs.docs['nearby/m3']; window.__fs.listeners.forEach((l) => l()); }")
        p.wait_for_timeout(100)
        check("a mom who leaves disappears", "TestPebble" not in text(p))

        # Failed opt out: still on, says so
        p.evaluate("() => { window.__fs.failWrites = 'unavailable'; }")
        tap(p)
        check("failed turn-off shows an error and stays on", state(p) == "true" and doc(p) and "Couldn't turn off Nearby" in p.inner_text("#toast"), p.inner_text("#toast"))
        set_city(p, "Pune")
        check("failed city change shows an error, nothing moved", "Couldn't save your city" in p.inner_text("#toast")
              and doc(p)["cityKey"] == "sunnyvale" and p.evaluate("AANGAN.city()") == "Sunnyvale", p.inner_text("#toast"))
        p.evaluate("() => { window.__fs.failWrites = null; }")

        # City change moves the entry; nickname follows; clearing removes it
        set_city(p, " PUNE ")
        check("city change moves the entry", doc(p)["cityKey"] == "pune" and "TestFaraway" in text(p) and "TestMango" not in text(p), doc(p))
        p.evaluate("() => AANGAN.saveNickname('TestRobin')")
        p.wait_for_timeout(200)
        check("nickname change follows", doc(p)["nickname"] == "TestRobin")
        p.click("#change-city")
        p.click("#sheet-city-clear")
        p.wait_for_timeout(200)
        check("clearing the city deletes the entry", doc(p) is None and p.locator("#city-gate").count() == 1)
        set_city_gate = p.locator("#gate-city")
        set_city_gate.fill("Sunnyvale")
        p.click("#gate-save")
        p.wait_for_timeout(200)
        check("setting a city again does not opt her back in", state(p) == "false" and doc(p) is None)

        # Opt in and out again
        tap(p)
        tap(p)
        check("turning off deletes the entry", doc(p) is None and state(p) == "false" and "TestMango" not in text(p))
        p.evaluate("() => { window.__fs.failWrites = 'permission-denied'; }")
        tap(p)
        check("failed turn-on shows an error and stays off", state(p) == "false" and doc(p) is None and "Couldn't turn on Nearby" in p.inner_text("#toast"))
        p.close()

        # Blocked mom hidden; state comes from the server, not this device
        p = boot(dict(MOMS, **{ME: entry("TestSparrow", "Sunnyvale", "sunnyvale")}), blocked=["TestTulip"])
        names = p.locator("article.mom b").all_inner_texts()
        check("already on, per the server", state(p) == "true")
        check("blocked mom hidden", names == ["TestMango", "TestPebble"], names)
        # Sign out removes it, and the next account starts clean
        p.goto(base + "#me")
        p.click("#sign-out")
        p.wait_for_timeout(400)
        check("signing out deletes the entry", doc(p) is None and doc(p, "nearby/m1") is not None)
        check("nothing about Nearby kept on the device", "nearby/" not in p.evaluate("JSON.stringify(localStorage)"))
        p.close()

        # Poor connection: leaving Nearby takes a while, and the screen says so meanwhile
        p = boot({ME: entry("TestSparrow", "Sunnyvale", "sunnyvale")})
        p.goto(base + "#me")
        p.evaluate("() => { const o = Backend.setNearby; window.__n = 0; Backend.setNearby = (...x) => { window.__n++; return new Promise((r) => setTimeout(r, 1200)).then(() => o(...x)); }; }")
        p.click("#sign-out")
        check("slow sign-out: the row says it is working", p.inner_text("#sign-out").strip() == "Signing out\u2026", p.inner_text("#sign-out"))
        p.evaluate("document.querySelector('#sign-out').click()")
        check("slow sign-out: a second tap does nothing", p.evaluate("window.__n") == 1, p.evaluate("window.__n"))
        p.locator("#google-signin").wait_for(timeout=5000)
        check("slow sign-out: it finishes", doc(p) is None)
        p.close()

        # Entry exists but the city is gone on this device: she can still turn it off
        p = boot({ME: entry("TestSparrow", "Sunnyvale", "sunnyvale")}, city="")
        check("can turn off without a city set", state(p) == "true")
        p.close()

        # Honest empty state
        p = boot({"nearby/m4": MOMS["nearby/m4"]})
        tap(p)
        check("empty state, no invented moms", "No other moms in Sunnyvale yet" in text(p) and p.locator("article.mom").count() == 0)
        shot(p, "empty.png")

        # City matching
        keys = p.evaluate("(l) => l.map(AANGAN.cityKey)", [
            "Sunnyvale ", "sunny  vale", "Sunnyvale,CA", "Sunnyvale, CA, USA", "sunnyvale , ca, U.S.", "Pune, India", "PUNE",
            "Birmingham", "Birmingham, UK", "birmingham, United Kingdom", "Birmingham, AL, USA", "San Jose, USA", "San Jose"])
        check("city keys", keys == ["sunnyvale", "sunny vale", "sunnyvale,ca", "sunnyvale,ca", "sunnyvale,ca", "pune", "pune",
                                    "birmingham", "birmingham,uk", "birmingham,uk", "birmingham,al", "san jose,usa", "san jose"], keys)
        br.close()
    httpd.shutdown()
    check("no page errors", not errors, errors)
    print("RESULT:", "PASS" if all(results) else "FAIL", "%d/%d" % (sum(results), len(results)))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
