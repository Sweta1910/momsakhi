"""firestore.rules for Meetups, against the real Firestore emulator (local, no live data).
Needs Java and the emulator jar; neither has to be installed system-wide:
  JAVA=/path/to/bin/java FIRESTORE_JAR=/path/to/cloud-firestore-emulator.jar python tests/meetups_rules_emulator.py
Part 1 sends good and forged writes over REST. Part 2 drives the real app.js + backend.js +
Firebase SDK (downloaded from gstatic) in a headless browser against the same rules.
"""
import base64, json, os, subprocess, sys, time, urllib.error, urllib.request
from datetime import datetime, timedelta, timezone
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
from playwright.sync_api import sync_playwright
from screenshots import _free_port, _serve

PORT = _free_port()  # never 8080: another emulator may be running there
ROOT = "projects/test/databases/(default)/documents"
URL = "http://127.0.0.1:%d/v1/" % PORT
MID = "MeetupAaaaaaaaaaaaa1"
results = []

def check(name, ok, detail=""):
    results.append(bool(ok)); print(("PASS " if ok else "FAIL ") + name + ("" if ok else " -- " + str(detail)[:500]))

def token(uid):
    enc = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
    return enc({"alg": "none", "typ": "JWT"}) + "." + enc({"sub": uid, "user_id": uid, "iat": int(time.time()), "exp": int(time.time()) + 3600, "aud": "test", "iss": "https://securetoken.google.com/test"}) + "."

def call(who, method, path, body=None):
    head = {"Content-Type": "application/json"}
    if who: head["Authorization"] = "Bearer " + ("owner" if who == "owner" else token(who))
    req = urllib.request.Request(URL + path, method=method, headers=head, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=20) as r: return r.status, r.read().decode()
    except urllib.error.HTTPError as e: return e.code, e.read().decode()

def val(v):
    if isinstance(v, bool): return {"booleanValue": v}
    if isinstance(v, int): return {"integerValue": str(v)}
    if isinstance(v, datetime): return {"timestampValue": v.strftime("%Y-%m-%dT%H:%M:%SZ")}
    return {"stringValue": v}

def write(who, path, data, stamp=("createdAt",), update=False):
    w = {"update": {"name": ROOT + "/" + path, "fields": {k: val(v) for k, v in data.items()}},
         "updateTransforms": [{"fieldPath": f, "setToServerValue": "REQUEST_TIME"} for f in stamp], "currentDocument": {"exists": update}}
    if update: w["updateMask"] = {"fieldPaths": list(data)}
    return call(who, "POST", ROOT + ":commit", {"writes": [w]})

def delete(who, path): return call(who, "DELETE", ROOT + "/" + path)
def get(who, path): return call(who, "GET", ROOT + "/" + path)
def yes(name, r): check("allowed: " + name, r[0] == 200, r)
def no(name, r): check("denied:  " + name, r[0] == 403, r)

def rules():
    soon = datetime.now(timezone.utc) + timedelta(days=3)
    good = {"uid": "host", "host": "MangoMom", "title": "Chai walk", "place": "Rose Garden", "desc": "", "city": "Pune", "cityKey": "pune", "tz": "Asia/Kolkata", "startsAt": soon, "cancelled": False}
    w = lambda who="host", mid=MID, **kw: write(who, "meetups/" + mid, dict(good, **kw))
    yes("seed a moderator (admin)", write("owner", "moderators/mod", {"ok": True}, ()))
    no("signed-out create", w(None)); no("hosting as another mom", w("mallory")); no("extra field", w(going=99))
    no("past start", w(startsAt=datetime.now(timezone.utc) - timedelta(hours=1))); no("start 2 years away", w(startsAt=soon + timedelta(days=730)))
    no("start as text", w(startsAt="tomorrow")); no("81-char title", w(title="x" * 81)); no("601-char description", w(desc="x" * 601))
    no("number as place", w(place=12345)); no("born cancelled", w(cancelled=True)); no("odd doc id", w(mid="short_id"))
    no("own createdAt", write("host", "meetups/" + MID, dict(good, createdAt=soon), ()))
    no("missing field", write("host", "meetups/" + MID, {k: v for k, v in good.items() if k != "place"}))
    yes("host a meetup", w())
    yes("Hindi text and emoji at normal length", w(mid="MeetupHindiaaaaaaaa1", host="नन्ही परी 🌼", title="चाय और सैर 🌼", city="पुणे", cityKey="पुणे"))
    yes("signed-in mom reads", get("amy", "meetups/" + MID)); no("signed-out read", get(None, "meetups/" + MID))
    rs = lambda who, uid=None, mid=MID, **kw: write(who, "meetupRsvps/%s_%s" % (mid, uid or who), dict({"meetup": mid, "uid": uid or who, "name": "SunnyLeaf", "cityKey": "pune"}, **kw))
    no("RSVP as another mom", rs("mallory", "amy")); no("host pads her own count", rs("host")); no("RSVP to a missing meetup", rs("amy", mid="MeetupMissingaaaaaa1"))
    no("RSVP in another city's list", rs("amy", cityKey="delhi")); no("21-char name", rs("amy", name="x" * 21)); no("extra RSVP field", rs("amy", n=5))
    no("second RSVP under another id", write("amy", "meetupRsvps/%s_amy2" % MID, {"meetup": MID, "uid": "amy", "name": "SunnyLeaf", "cityKey": "pune"}))
    yes("RSVP as herself", rs("amy")); no("editing an RSVP", write("amy", "meetupRsvps/%s_amy" % MID, {"name": "Other"}, (), True))
    no("deleting another mom's RSVP", delete("mallory", "meetupRsvps/%s_amy" % MID)); no("host deleting a mom's RSVP", delete("host", "meetupRsvps/%s_amy" % MID))
    no("signed-out RSVP read", get(None, "meetupRsvps/%s_amy" % MID)); yes("cancel own RSVP", delete("amy", "meetupRsvps/%s_amy" % MID)); yes("RSVP again", rs("amy"))
    cancel = lambda who, **kw: write(who, "meetups/" + MID, dict({"cancelled": True}, **kw), ("cancelledAt",), True)
    no("another mom cancels", cancel("amy")); no("host edits the place", write("host", "meetups/" + MID, {"place": "Elsewhere"}, (), True)); no("cancel plus a changed title", cancel("host", title="Changed"))
    no("host deletes (moms going must see the cancel)", delete("host", "meetups/" + MID)); yes("host cancels", cancel("host"))
    no("un-cancel", write("host", "meetups/" + MID, {"cancelled": False}, ("cancelledAt",), True)); no("RSVP to a cancelled meetup", rs("bea"))
    yes("moderator cancels", write("mod", "meetups/MeetupHindiaaaaaaaa1", {"cancelled": True}, ("cancelledAt",), True))
    yes("report a meetup", write("bea", "reports/r1", {"postId": "meetup:" + MID, "reason": "Spam", "reporterUid": "bea"})); no("mom reads reports", get("amy", "reports/r1"))
    yes("moderator reads the report", get("mod", "reports/r1")); yes("moderator deletes an RSVP", delete("mod", "meetupRsvps/%s_amy" % MID)); yes("moderator deletes the meetup", delete("mod", "meetups/" + MID))
    for p in ("postAuthors/x", "profiles/amy", "userReactions/amy/marks/x"): no("another mom reads " + p, get("mallory", p))

def app():
    """Real app + real SDK + these rules: host, RSVP from a second mom, cancel, moderator."""
    fake = open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8").read()
    real = "https://www.gstatic.com/firebasejs/10.4.0/firebase-firestore.js"
    wrap = ("import * as R from '%s?real'; export * from '%s?real';"
            "export function connectFirestoreEmulator(db, h, p) { R.connectFirestoreEmulator(db, h, %d, { mockUserToken: { sub: window.__fs.user.uid, user_id: window.__fs.user.uid } }); }") % (real, real, PORT)
    port = _free_port(); httpd = _serve(port); errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()
        def open_as(uid, nick):
            ctx = br.new_context(viewport={"width": 390, "height": 844}, timezone_id="Asia/Kolkata", service_workers="block")
            def js(r, body): r.fulfill(body=body, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"})
            ctx.route("**/firebase-auth.js", lambda r: js(r, fake)); ctx.route("**/firebase-firestore.js", lambda r: js(r, wrap))
            ctx.route("**/firebase-config.js*", lambda r: js(r, "window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};"))
            ctx.add_init_script("window.__fs = {docs: {}, listeners: [], user: %s}; localStorage.setItem('aangan.demo.v1', %s);" % (
                json.dumps({"uid": uid, "providerData": [{"providerId": "google.com"}]}),
                json.dumps(json.dumps({"onboarded": True, "memberUid": uid, "city": "Pune", "profile": {"nickname": nick, "stages": [], "langs": []}}))))
            call("owner", "PATCH", ROOT + "/profiles/" + uid, {"fields": {"nickname": val(nick), "city": val("Pune")}})
            page = ctx.new_page(); page.set_default_timeout(15000)
            page.on("pageerror", lambda e: errors.append(str(e))); page.on("dialog", lambda d: d.accept())
            page.goto("http://127.0.0.1:%d/index.html?emu=1#meetups" % port); page.locator("#meetups-live").wait_for()
            page.wait_for_function("!document.querySelector('#screen').innerText.includes('Loading')")
            return page
        toast = lambda p, t: p.wait_for_function("(t) => document.querySelector('#toast').textContent.includes(t)", arg=t)
        h, g = open_as("h1", "MangoMom"), open_as("g1", "SunnyLeaf")
        h.click("#host-meetup-btn"); h.fill("#meet-title", "Sandpit songs"); h.fill("#meet-date", (datetime.now() + timedelta(days=4)).strftime("%Y-%m-%d"))
        h.fill("#meet-time", "16:30"); h.fill("#meet-place", "Banyan Park"); h.click("#meet-save"); toast(h, "Your meetup is live")
        g.locator("#meetups-live article").wait_for(); check("app: other mom sees it live", "Sandpit songs" in g.inner_text("#meetups-live") and "4:30" in g.inner_text("#meetups-live"))
        g.context.set_offline(True); g.click("[data-act='meet-rsvp']"); g.click("#meet-going"); g.wait_for_timeout(1500)
        t = g.inner_text("#meetups-live"); check("app: offline RSVP is not shown as done", "0 going" in t and "Saving" in t and "on the list" not in g.inner_text("#toast"), t)
        g.context.set_offline(False); g.set_default_timeout(45000); toast(g, "You're on the list")
        h.wait_for_function("document.querySelector('#meetups-live').innerText.includes('1 going')"); check("app: host sees the true count", True)
        h.click("#meetups-live article h3"); h.locator("#meet-cancel").wait_for(); h.click("#meet-cancel"); toast(h, "Meetup cancelled")
        g.wait_for_function("document.querySelector('#meetups-live').innerText.includes('Cancelled by the host')"); check("app: a going mom sees the cancel live", True)
        g.click("#meetups-live article h3"); g.click("#meet-menu"); g.click("[data-act='report-start']"); g.locator("[data-act='report-done']").first.click(); toast(g, "moderator will review")
        m = open_as("mod", "ModMom"); m.goto(m.url.split("#")[0] + "#mod"); m.locator("[data-act='mod-meet-remove']").first.click(); toast(m, "Meetup removed")
        g.wait_for_function("document.querySelector('#screen').innerText.includes(\"isn't here\")"); check("app: moderator removal reaches the other mom", True)
        check("app: no page errors", not errors, errors); br.close()
    httpd.shutdown()

def main():
    java, jar = os.environ.get("JAVA"), os.environ.get("FIRESTORE_JAR")
    if not java or not jar:
        print("NOT RUN: set JAVA and FIRESTORE_JAR (see the top of this file)"); return 2
    emu = subprocess.Popen([java, "-jar", jar, "--host=127.0.0.1", "--port=%d" % PORT, "--rules=" + os.path.join(HERE, "..", "firestore.rules")], stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for _ in range(100):
            try: urllib.request.urlopen("http://127.0.0.1:%d/" % PORT, timeout=1); break
            except OSError: time.sleep(0.2)
        assert emu.poll() is None, "the emulator did not start"
        rules(); app()
    finally:
        emu.terminate(); emu.wait()
    print("%d/%d passed" % (sum(results), len(results)))
    return 0 if results and all(results) else 1

if __name__ == "__main__":
    sys.exit(main())
