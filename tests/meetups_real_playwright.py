"""Headless check of real Meetups (2026-12-28): the real app.js and backend.js in REAL
mode against the in-memory Firebase in tests/fake_firebase.js. No network, no accounts;
all names and places are invented. The rules have their own test: meetups_rules_emulator.py.
Run: python tests/meetups_real_playwright.py [shots_dir]   (exit 1 on failure)
"""
import json, os, sys, time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
from playwright.sync_api import sync_playwright
from screenshots import _free_port, _serve

SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
# The shared fake, plus a switch (window.__fs.fail) that makes every write be refused.
FAKE = open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8").read().replace(
    "const later = (f) => new Promise((r) => setTimeout(() => r(f()), 5));",
    "const later = (f) => new Promise((r, x) => setTimeout(() => (S.fail && /fire\\(\\)/.test(String(f))) ? x(Object.assign(new Error('denied'), { code: 'permission-denied' })) : r(f()), 5));")
assert "S.fail" in FAKE, "fake_firebase.js changed: update the patch above"
IST = ZoneInfo("Asia/Kolkata")
DAY = 86400000
NOW = int(time.time() * 1000)

def at(days, hour, minute=0):
    d = (datetime.now(IST) + timedelta(days=days)).replace(hour=hour, minute=minute, second=0, microsecond=0)
    return int(d.timestamp() * 1000)

def meetup(uid, host, title, place, start, city="Pune", **kw):
    return dict({"uid": uid, "host": host, "title": title, "place": place, "desc": "Bring a mat and a snack. Babies and toddlers welcome.",
                 "city": city, "cityKey": " ".join(city.lower().split()), "tz": "Asia/Kolkata", "startsAt": start, "cancelled": False, "createdAt": NOW - DAY}, **kw)

def rsvp(mid, uid, name, city="pune"):
    return {"meetup": mid, "uid": uid, "name": name, "cityKey": city, "createdAt": NOW - 1000}

def seed():
    return {
        "meetups/later": meetup("u3", "BlueKite", "Toy swap morning", "Lotus Library, front lawn", at(9, 11)),
        "meetups/soon": meetup("u2", "MangoMom", "Chai & stroller walk", "Rose Garden, main gate", at(3, 10), city="PUNE"),
        "meetups/mid": meetup("u4", "RainyDay", "Story time for toddlers", "Peepal Park, bandstand", at(5, 17, 30)),
        "meetups/past": meetup("u2", "MangoMom", "Yesterday picnic", "Old Fort lawn", NOW - 60000),
        "meetups/delhi": meetup("u2", "MangoMom", "Delhi walk", "Lake Park", at(2, 9), city="Delhi"),
        "meetupRsvps/soon_u3": rsvp("soon", "u3", "BlueKite"),
        "meetupRsvps/soon_u4": rsvp("soon", "u4", "RainyDay"),
    }

results = []
def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok or not detail else " -- " + str(detail)[:600]))

def main():
    port = _free_port(); httpd = _serve(port); base = "http://127.0.0.1:%d/index.html" % port
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def open_as(uid, nick, docs, route="#meetups", city=" Pune  ", tz="Asia/Kolkata", mod=False, blocked=()):
            docs = dict(docs, **{"profiles/" + uid: {"nickname": nick, "city": city, "stages": ["Toddler"], "langs": ["English"]}})
            if mod:
                docs["moderators/" + uid] = {"ok": True}
            local = {"onboarded": True, "memberUid": uid, "city": city, "blocked": list(blocked),
                     "profile": {"nickname": nick, "anonByDefault": True, "stages": ["Toddler"], "langs": ["English"]}}
            user = {"uid": uid, "email": "x@example.invalid", "displayName": nick, "providerData": [{"providerId": "google.com"}]}
            ctx = br.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, timezone_id=tz, service_workers="block")
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            ctx.route("**/firebase-config.js*", lambda r: r.fulfill(body="window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};", content_type="application/javascript"))
            ctx.add_init_script("window.__fs = { docs: %s, listeners: [], user: %s }; if (!localStorage.getItem('aangan.demo.v1')) localStorage.setItem('aangan.demo.v1', %s);"
                                % (json.dumps(docs), json.dumps(user), json.dumps(json.dumps(local))))
            page = ctx.new_page()
            page.set_default_timeout(8000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())
            page.goto(base + route)
            page.wait_for_function("window.Backend.user && !document.querySelector('#screen').innerText.includes('Loading')")
            page.wait_for_timeout(300)
            return page

        def docs_of(page, prefix=""):
            return page.evaluate("(p) => Object.fromEntries(Object.entries(window.__fs.docs).filter(([k]) => k.startsWith(p)))", prefix)
        def screen(page): return page.inner_text("#screen")
        def titles(page): return page.locator("#meetups-live h3").all_inner_texts()
        def toast(page, text): page.wait_for_function("(t) => document.querySelector('#toast').textContent.includes(t)", arg=text)
        def shot(page, name):
            if SHOTS:
                os.makedirs(SHOTS, exist_ok=True)
                page.wait_for_function("!document.querySelector('#toast').classList.contains('show')")
                page.wait_for_timeout(500)
                page.screenshot(path=os.path.join(SHOTS, name))

        # ---- list
        p = open_as("u1", "SunnyLeaf", seed())
        check("list is soonest first, city ignores capitals and spaces", titles(p) == ["Chai & stroller walk", "Story time for toddlers", "Toy swap morning"], titles(p))
        check("other city hidden", "Delhi walk" not in screen(p))
        check("past hidden", "Yesterday picnic" not in screen(p))
        check("true count on the list", "2 going" in p.inner_text("#event-soon") and "0 going" in p.inner_text("#event-mid"))
        demo = p.evaluate("AANGAN_DATA.moms.map(m => m.nickname).concat(AANGAN_DATA.events.map(e => e.title))")
        check("no 'coming soon' on Meetups", "coming soon" not in screen(p).lower())
        shot(p, "list.png")

        # ---- RSVP and cancel
        p.goto(base + "#meetup/soon"); p.locator("#meet-count").wait_for()
        names = p.locator(".attendee-list b").all_inner_texts()
        check("detail shows only real attendees", names == ["BlueKite", "RainyDay"], names)
        check("no demo people or events", len(demo) > 5 and not [n for n in demo if n in screen(p)])
        p.click("#meet-rsvp-soon")
        check("told who sees her name before RSVP", "will see your nickname, SunnyLeaf" in p.inner_text("#meet-rsvp-note") and "meetupRsvps/soon_u1" not in docs_of(p))
        p.click("#meet-going"); toast(p, "You're on the list")
        d = docs_of(p, "meetupRsvps/soon_u1").get("meetupRsvps/soon_u1", {})
        check("RSVP saved on the server", d.get("uid") == "u1" and d.get("name") == "SunnyLeaf" and set(d) == {"meetup", "uid", "name", "cityKey", "createdAt"}, d)
        check("count is now 3", p.inner_text("#meet-count") == "Going (3)", p.inner_text("#meet-count"))
        shot(p, "detail.png")
        p.click("#meet-rsvp-soon"); toast(p, "RSVP cancelled")
        check("RSVP cancel removes it", "meetupRsvps/soon_u1" not in docs_of(p) and p.inner_text("#meet-count") == "Going (2)")

        # ---- failed writes
        p.evaluate("window.__fs.fail = true")
        p.click("#meet-rsvp-soon"); p.click("#meet-going"); toast(p, "Couldn't save your RSVP")
        p.wait_for_timeout(100)
        check("failed RSVP shows an error, not success", p.inner_text("#meet-count") == "Going (2)" and "RSVP" in p.inner_text("#meet-rsvp-soon"))

        # ---- host
        p.goto(base + "#meetups"); p.click("#host-meetup-btn"); p.locator("#meet-form").wait_for()
        form = p.inner_text("#sheet")
        check("host form: public place and nickname notes", "Never a home address" in form and "will see your nickname, SunnyLeaf" in form and "never link it to your anonymous posts" in form)
        day = datetime.now(IST) + timedelta(days=4)
        p.fill("#meet-title", "Sandpit <b>& songs</b>"); p.fill("#meet-date", (day - timedelta(days=6)).strftime("%Y-%m-%d")); p.fill("#meet-time", "16:30")
        p.fill("#meet-place", "Banyan Park, sandpit"); p.fill("#meet-desc", "Buckets welcome. Ages 1 to 4.")
        before = len(docs_of(p, "meetups/"))
        p.click("#meet-save"); toast(p, "in the future")
        check("past date refused", len(docs_of(p, "meetups/")) == before)
        p.fill("#meet-date", day.strftime("%Y-%m-%d"))
        p.click("#meet-save"); toast(p, "Couldn't publish")
        check("failed publish keeps her form and saves nothing", p.input_value("#meet-title") == "Sandpit <b>& songs</b>" and p.is_enabled("#meet-save") and len(docs_of(p, "meetups/")) == before)
        p.evaluate("window.__fs.fail = false")
        p.fill("#meet-title", "Sandpit & songs"); shot(p, "host.png"); p.fill("#meet-title", "Sandpit <b>& songs</b>")
        p.click("#meet-save"); toast(p, "Your meetup is live")
        new = [(k, v) for k, v in docs_of(p, "meetups/").items() if v["uid"] == "u1"]
        check("hosted meetup saved", len(new) == 1, new)
        mid, doc = new[0][0].split("/")[1], new[0][1]
        start = doc["startsAt"]
        check("saved with her nickname, city and time zone", doc["host"] == "SunnyLeaf" and doc["cityKey"] == "pune" and doc["tz"] in ("Asia/Kolkata", "Asia/Calcutta") and doc["cancelled"] is False, doc)
        check("new meetup sits in date order, text escaped", titles(p)[1] == "Sandpit <b>& songs</b>", titles(p))
        ms = p.evaluate("(id) => { const s = window.__fs.docs['meetups/' + id].startsAt; return s.toMillis ? s.toMillis() : s; }", mid)
        check("start time is the right moment", ms == at(4, 16, 30), (ms, start))
        store = dict(seed(), **{"meetups/" + mid: dict(doc, startsAt=ms), "meetupRsvps/%s_u2" % mid: rsvp(mid, "u2", "MangoMom")})

        # ---- time zones: a mom whose phone is in New York sees the meetup's own clock
        ny = open_as("u5", "FarAway", store, "#meetup/" + mid, tz="America/New_York")
        check("other time zone shows the meetup's clock and names it", "4:30 PM GMT+5:30" in screen(ny).replace(" ", " "), screen(ny))

        # ---- host cancels; a mom who is going sees it, others don't
        h = open_as("u1", "SunnyLeaf", store, "#meetup/" + mid)
        h.click("#meet-cancel"); toast(h, "Meetup cancelled")
        c = docs_of(h, "meetups/" + mid)["meetups/" + mid]
        check("host cancel saved", c["cancelled"] is True and c.get("cancelledAt"))
        store["meetups/" + mid] = dict(c, startsAt=ms)
        g = open_as("u2", "MangoMom", store)
        check("a mom who was going sees Cancelled", "Cancelled by the host" in g.inner_text("#event-" + mid))
        g.goto(base + "#meetup/" + mid); g.locator("#meet-cancelled").wait_for()
        check("cancelled detail has no RSVP button", g.locator("[data-act='meet-rsvp']").count() == 0 and g.locator("#meet-cancel").count() == 0)
        o = open_as("u5", "FarAway", store)
        check("others no longer see it", "Sandpit" not in screen(o))
        o.goto(base + "#meetup/soon"); o.locator("#meet-rsvp-soon").wait_for()
        check("only the host gets a cancel button", o.locator("#meet-cancel").count() == 0)

        # ---- report -> moderator removes
        o.click("#meet-menu"); o.click("[data-act='report-start']"); o.locator("[data-act='report-done']").first.click(); toast(o, "moderator will review")
        reps = docs_of(o, "reports/")
        r = list(reps.values())[0] if reps else {}
        check("report saved", r.get("postId") == "meetup:soon" and r.get("reporterUid") == "u5", reps)
        m = open_as("u9", "ModMom", dict(store, **reps), "#mod", mod=True, city="Delhi")
        m.locator("[data-act='mod-meet-remove']").wait_for()
        m.wait_for_function("document.querySelector('#screen').innerText.includes('Rose Garden')")
        check("moderator sees the reported meetup, even from another city", "Chai & stroller walk" in screen(m) and "Hosted by MangoMom" in screen(m))
        m.click("[data-act='mod-meet-remove']"); toast(m, "Meetup removed")
        left = docs_of(m)
        check("moderator remove clears meetup, RSVPs and report", not [k for k in left if k == "meetups/soon" or k.startswith("meetupRsvps/soon_") or k.startswith("reports/")])

        # ---- blocked host
        b = open_as("u1", "SunnyLeaf", seed(), blocked=["MangoMom"])
        check("blocked host's meetup hidden", titles(b) == ["Story time for toddlers", "Toy swap morning"], titles(b))
        b.goto(base + "#meetup/soon"); b.wait_for_function("document.querySelector('#screen').innerText.includes(\"isn't here\")")
        check("blocked host's meetup hidden by link too", "Rose Garden" not in screen(b))

        # ---- honest empty state, welcome text, demo mode
        e = open_as("u1", "SunnyLeaf", {})
        check("honest empty state", "No meetups in Pune yet" in screen(e) and "going" not in e.inner_text("#meetups-live"), screen(e))
        wel = e.evaluate("AANGAN.V.welcome().html")
        check("welcome no longer says coming soon", "Meetups in your city" in wel and "coming soon" not in wel.lower())
        dctx = br.new_context(viewport={"width": 390, "height": 844}, service_workers="block")
        dctx.route("**/firebase-config.js*", lambda r: r.fulfill(body="window.FIREBASE_CONFIG = null;", content_type="application/javascript"))
        dctx.add_init_script("localStorage.setItem('aangan.demo.v1', JSON.stringify({onboarded: true, city: 'Pune'}))")
        dp = dctx.new_page(); dp.on("pageerror", lambda x: errors.append(str(x))); dp.goto(base + "#meetups")
        dp.locator("[data-act='rsvp']").first.click()
        check("demo mode still works", "sample data (demo)" in screen(dp) and "Going (1)" in screen(dp))
        br.close()
    httpd.shutdown()
    check("no page errors", not errors, errors)
    print("%d/%d passed" % (sum(results), len(results)))
    return 0 if all(results) else 1

if __name__ == "__main__":
    sys.exit(main())
