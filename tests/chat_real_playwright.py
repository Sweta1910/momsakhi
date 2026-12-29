"""Headless check of hellos and private chat (2026-12-28): the real app.js and backend.js
in REAL mode against the in-memory Firebase in tests/fake_firebase.js. Several moms are
open at once and share one pretend server. Every mom and message is invented. The fake
has no rules: what the server refuses is tested by tests/chat_rules_emulator.py.
Run: python tests/chat_real_playwright.py [shots_dir]   (exit 1 on failure)
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
from playwright.sync_api import sync_playwright  # noqa: E402
from screenshots import _free_port, _serve  # noqa: E402

SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
with open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8") as fh:
    FAKE = fh.read()
NOW = int(time.time() * 1000)
MIN = 60000
NAMES = {"uA": "MangoMom", "uB": "TulipTara", "uC": "QuietFern"}
STORE = "aangan.demo.v1"
results = []


def check(name, ok, detail=""):
    results.append(bool(ok))
    print(("PASS " if ok else "FAIL ") + name + ("" if ok or detail == "" else " -- " + str(detail)[:500]))


def hello(a, b, ago=60):
    return {"from": a, "to": b, "name": NAMES.get(a, "LotusLeaf"), "createdAt": NOW - ago * MIN}


def main():
    port = _free_port()
    httpd = _serve(port)
    base = "http://127.0.0.1:%d/index.html" % port
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def boot(uid, docs, route="#nearby"):
            docs = dict(docs)
            for u, n in NAMES.items():
                docs.setdefault("nearby/" + u, {"nickname": n, "city": "Pune", "cityKey": "pune", "createdAt": 1})
            docs["profiles/" + uid] = {"nickname": NAMES[uid], "city": "Pune", "stages": ["Toddler"], "langs": ["English"]}
            local = {"onboarded": True, "memberUid": uid, "city": "Pune", "chats": {"m1": [{"from": "them", "text": "DEMO", "time": "1"}]}, "req": {"m1": "accepted"},
                     "profile": {"nickname": NAMES[uid], "stages": ["Toddler"], "langs": ["English"], "anonByDefault": True}}
            user = {"uid": uid, "email": "x@example.invalid", "displayName": "Test", "providerData": [{"providerId": "google.com"}]}
            ctx = br.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, service_workers="block")
            ctx.route("**/firebasejs/10.4.0/firebase-*.js", lambda r: r.fulfill(
                body=FAKE, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"}))
            ctx.route("**/firebase-config.js*", lambda r: r.fulfill(
                body="window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};", content_type="application/javascript"))
            ctx.add_init_script("window.__fs = {docs: %s, listeners: [], user: %s}; if (!localStorage.getItem('%s')) localStorage.setItem('%s', %s);"
                                % (json.dumps(docs), json.dumps(user), STORE, STORE, json.dumps(json.dumps(local))))
            page = ctx.new_page()
            page.set_default_timeout(8000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(base + route)
            page.wait_for_function("window.Backend.user && !document.querySelector('#screen').innerText.match(/Loading|Checking/)")
            page.wait_for_timeout(200)
            return page

        def docs(page):
            return page.evaluate("window.__fs.docs")

        def sync(src, *others):
            """Copy one page's pretend server to the others, as the shared Firestore would."""
            src.wait_for_timeout(150)
            d = docs(src)
            for o in others:
                o.evaluate("(d) => { window.__fs.docs = d; window.__fs.listeners.forEach((l) => l()); }", d)
                o.wait_for_timeout(100)

        def text(page):
            return page.inner_text("#screen")

        def toast(page):
            return page.inner_text("#toast")

        def go(page, route):
            page.evaluate("(h) => { location.hash = h; }", route)
            page.wait_for_timeout(200)

        def send(page, msg):
            page.fill("#chat-text", msg)
            page.click("#chat-send")
            page.wait_for_timeout(150)

        def fail(page, code):
            page.evaluate("(c) => { window.__fs.failWrites = c; }", code)

        def shot(page, name):
            if SHOTS:
                os.makedirs(SHOTS, exist_ok=True)
                page.wait_for_timeout(3000)  # let the toast go
                page.screenshot(path=os.path.join(SHOTS, name))

        def card(page, name):
            return page.locator("article.mom", has_text=name)

        a, b, c = boot("uA", {}), boot("uB", {}), boot("uC", {})
        go(a, "#chats")
        check("empty inbox is honest", "No chats yet" in text(a) and a.locator(".inbox-row, .hello-card").count() == 0, text(a))
        check("no unread dot with nothing new", not a.is_visible("#open-chats .dot") if a.locator("#open-chats").count() else True)
        go(a, "#nearby")

        # One-sided hi
        fail(a, "unavailable")
        card(a, "TulipTara").locator('[data-act="hi"]').click()
        a.wait_for_timeout(150)
        check("failed hi says so and is not shown as sent", "Couldn't send your hi" in toast(a) and "Hi sent" not in text(a) and card(a, "TulipTara").locator('[data-act="hi"]').is_enabled(), toast(a))
        fail(a, None)
        card(a, "TulipTara").locator('[data-act="hi"]').click()
        a.wait_for_timeout(200)
        h = docs(a).get("hellos/uA_uB", {})
        check("hi saved with four fields only", sorted(h) == ["createdAt", "from", "name", "to"] and h["name"] == "MangoMom", h)
        check("one hi only: the button is gone", card(a, "TulipTara").locator('[data-act="hi"]').count() == 0 and "Hi sent" in card(a, "TulipTara").inner_text())
        go(a, "#chat/uB")
        check("one-sided hi opens no chat", a.locator("#chat-text").count() == 0 and "Chat is locked" in text(a), text(a))
        sync(a, b, c)
        go(b, "#home")
        check("receiver gets an in-app dot", b.is_visible("#open-chats .dot"))
        go(b, "#chat/uA")
        check("receiver cannot write before saying hi back", b.locator("#chat-text").count() == 0 and "said hi" in text(b))
        go(b, "#chats")
        check("receiver sees who said hi", "MangoMom said hi" in text(b) and b.locator('[data-act="hi-ignore"]').count() == 1, text(b))
        go(c, "#chats")
        check("third mom sees no hello", "No chats yet" in text(c) and "Tulip" not in text(c))

        # Mutual hi, messages both ways
        b.locator('[data-act="hi"]').click()
        b.wait_for_selector("#chat-text")
        check("mutual hi opens the chat", b.evaluate("location.hash") == "#chat/uA" and "both said hi" in text(b))
        check("safety line", "don't share your address or money details" in text(b))
        go(a, "#home")
        sync(b, a, c)
        check("first mom is told in the app that chat is open", a.is_visible("#open-chats .dot"))
        go(a, "#chat/uB")
        send(a, "Hello Tara")
        a.wait_for_timeout(5)
        send(a, "<img src=x onerror=\"window.__xss=1\"> & <b>bold</b>")
        b.fill("#chat-text", "half a thought")
        sync(a, b, c)
        got = b.locator(".msg.them").all_inner_texts()
        check("messages reach the other mom live, in order", len(got) == 2 and got[0].startswith("Hello Tara"), got)
        check("text is escaped", "<b>bold</b>" in got[1] and b.locator("#msgs img, .msg b").count() == 0 and not b.evaluate("window.__xss || 0"), got)
        check("a new message leaves what she is typing alone", b.input_value("#chat-text") == "half a thought" and b.evaluate("document.activeElement.id") == "chat-text")
        check("composer cleared after a real send", a.input_value("#chat-text") == "")
        check("length limit", a.get_attribute("#chat-text", "maxlength") == "1000")
        sync(b, a, c)
        check("no read receipt shown to the sender", "read" not in text(a).lower() and "seen" not in text(a).lower(), text(a))
        go(c, "#chats")
        check("third mom sees nothing", "No chats yet" in text(c) and "Hello Tara" not in text(c))
        go(c, "#chat/uA")
        check("third mom has no composer", c.locator("#chat-text").count() == 0 and "Hello Tara" not in text(c))

        # Failed send
        fail(b, "unavailable")
        n = len([k for k in docs(b) if "/messages/" in k])
        send(b, "Please keep me")
        check("failed send keeps her text, shows an error, adds no message", b.input_value("#chat-text") == "Please keep me" and "Couldn't send your message" in toast(b)
              and "Please keep me" not in b.inner_text("#msgs") and len([k for k in docs(b) if "/messages/" in k]) == n, toast(b))
        go(b, "#home")
        go(b, "#chat/uA")
        check("unsent text survives leaving the chat", b.input_value("#chat-text") == "Please keep me")
        fail(b, "permission-denied")
        b.click("#chat-send")
        b.wait_for_timeout(150)
        check("a refused message is not called sent", b.input_value("#chat-text") == "Please keep me" and "can't be delivered" in toast(b), toast(b))
        fail(b, None)
        b.click("#chat-send")
        b.wait_for_timeout(150)
        check("retry sends it", b.input_value("#chat-text") == "" and "Please keep me" in b.inner_text("#msgs"))
        sync(b, a, c)
        go(a, "#chats")
        go(b, "#chats")
        check("inbox lists the chat with its last message", "TulipTara" in text(a) and "Please keep me" in text(a) and "You: Please keep me" in text(b), text(a))

        # Report: told first, only those messages
        go(a, "#chat/uB")
        a.click("#chat-menu")
        a.click("#chat-report")
        what = a.inner_text("#sheet")
        check("told what a moderator will see before sending", "3 messages below, from both of you" in what and "Nothing else in this chat" in what
              and all(t in what for t in ("Hello Tara", "Please keep me", "both account IDs")) and not [k for k in docs(a) if k.startswith("reports/")], what)
        fail(a, "unavailable")
        a.locator('[data-act="chat-report-send"]').first.click()
        a.wait_for_timeout(150)
        check("failed report is not thanked", "Couldn't send your report" in toast(a) and not [k for k in docs(a) if k.startswith("reports/")], toast(a))
        fail(a, None)
        a.locator('[data-act="chat-report-send"]').first.click()
        a.wait_for_timeout(200)
        rep = docs(a).get("reports/chat_uA_uB_uA", {})
        mids = [k.split("/")[-1] for k in docs(a) if k.startswith("chats/uA_uB/messages/")]
        check("report saved: message ids, no copied text", sorted(rep) == ["about", "aboutName", "createdAt", "messages", "postId", "reason", "reporterUid"]
              and sorted(rep["messages"]) == sorted(mids) and rep["about"] == "uB" and rep["reason"] == "Unkind or shaming", rep)
        secret = dict(docs(a), **{"moderators/uC": {"ok": True}, "chats/uA_uB/messages/later": {"from": "uB", "text": "Sent after the report", "createdAt": NOW + 9e6}})
        m = boot("uC", secret, "#mod")
        m.wait_for_function("document.querySelector('#screen').innerText.includes('Please keep me')")
        check("moderator sees the reported messages only", "Private chat with TulipTara" in text(m) and "Hello Tara" in text(m) and "Sent after the report" not in text(m), text(m))
        go(m, "#chats")
        check("moderator has no chat list", "No chats yet" in text(m))
        m.close()

        # Block from the chat, by one side; the other can't get through and keeps her text
        a.click("#chat-menu")
        fail(a, "unavailable")
        a.click("#chat-block")
        a.wait_for_timeout(150)
        check("failed block says so and does not claim it", "Couldn't block TulipTara" in toast(a) and a.locator("#chat-text").count() == 1, toast(a))
        fail(a, None)
        a.click("#chat-block")
        a.wait_for_timeout(200)
        check("block saved on the server", docs(a).get("chatPrivate/uA/moms/uB", {}).get("blocked") is True, docs(a).get("chatPrivate/uA/moms/uB"))
        check("blocked chat has no composer", a.locator("#chat-text").count() == 0 and "You blocked TulipTara" in text(a), text(a))
        go(a, "#nearby")
        check("blocked mom leaves her Nearby list", "TulipTara" not in text(a) and "QuietFern" in text(a))
        go(a, "#chats")
        check("blocked chat leaves the inbox", a.locator(".inbox-row").count() == 0)
        sync(a, b)
        go(b, "#chat/uA")
        check("the other mom is not told she is blocked", "blocked" not in text(b).lower())
        go(a, "#me")
        a.click('[data-act="blocked-list"]')
        a.locator('#sheet [data-act="chat-unblock"]').click()
        a.wait_for_timeout(200)
        go(a, "#chat/uB")
        check("unblock brings the chat back", a.locator("#chat-text").count() == 1 and "Hello Tara" in text(a))

        # Block from the other side
        b.click("#chat-menu")
        b.click("#chat-block")
        b.wait_for_timeout(200)
        check("either side can block", docs(b)["chatPrivate/uB/moms/uA"].get("blocked") is True and b.locator("#chat-text").count() == 0)

        # Sign out, then another mom on the same device
        a.fill("#chat-text", "private draft")
        a.click("#chat-menu")
        a.click("#chat-report")
        a.locator('#sheet [data-act="sheet-close"]').click()
        go(a, "#me")
        a.click("#sign-out")
        a.wait_for_timeout(400)
        check("sign-out clears the screen and the device", "TulipTara" not in text(a) and "Tara" not in a.evaluate("JSON.stringify(localStorage) + JSON.stringify(sessionStorage)"))
        check("sign-out leaves her hellos and chats on the server", "hellos/uA_uB" in docs(a) and "nearby/uA" not in docs(a))
        a.evaluate("""() => { const f = window.__fs; f.docs['profiles/uC'] = {nickname: 'QuietFern', city: 'Pune', stages: [], langs: []};
            f.user = {uid: 'uC', providerData: [{providerId: 'google.com'}]}; f.authCbs.forEach((cb) => cb(f.user)); }""")
        a.wait_for_timeout(400)
        go(a, "#chats")
        nxt = text(a)
        go(a, "#chat/uB")
        check("next account on this device sees none of it", "No chats yet" in nxt and "Hello Tara" not in text(a) and a.locator("#chat-text").count() == 0 and not [w for w in ("private draft", "Hello Tara", "Please keep me") if w in a.content()], nxt)

        # Hellos: ignore quietly, block from a hi
        d = boot("uA", {"hellos/uB_uA": hello("uB", "uA"), "hellos/uC_uA": hello("uC", "uA", 5)}, "#chats")
        check("newest hello first", d.locator(".hello-card b").all_inner_texts() == ["QuietFern said hi 👋", "TulipTara said hi 👋"], d.locator(".hello-card b").all_inner_texts())
        d.locator(".hello-card", has_text="QuietFern").locator('[data-act="hi-ignore"]').click()
        d.wait_for_timeout(200)
        check("ignored hello goes; only her private note records it", "QuietFern" not in text(d) and docs(d)["chatPrivate/uA/moms/uC"].get("ignored") is True
              and sorted(docs(d)["hellos/uC_uA"]) == ["createdAt", "from", "name", "to"])
        e = boot("uC", docs(d))
        check("the sender is not told she was ignored", "Hi sent" in card(e, "MangoMom").inner_text() and "ignore" not in text(e).lower())
        e.close()
        d.locator('[data-act="hi-menu"]').click()
        d.click("#chat-block")
        d.wait_for_timeout(200)
        check("block from a hi", docs(d)["chatPrivate/uA/moms/uB"].get("blocked") is True and "TulipTara" not in text(d) and "No chats yet" in text(d))
        go(d, "#nearby")
        check("a mom she ignored can still get a hi later", "Say hi" in card(d, "QuietFern").inner_text() and "TulipTara" not in text(d))
        d.close()

        # No say hi on posts, and nothing invented
        post = {"title": "Sleep question", "body": "Any tips?", "createdAt": NOW, "replyCount": 0, "circle": None, "hue": "teal", "meta": "Mom"}
        p = boot("uA", {"posts/anon0000001": dict(post, anon=True, author=None), "posts/named000001": dict(post, anon=False, author="TulipTara", uid="uB", title="Named post")}, "#home")
        seen = [p.locator('[data-act="hi"]').count()]
        go(p, "#q/anon0000001")
        seen.append(p.locator('[data-act="hi"], a[href^="#chat/"]').count())
        check("no say hi on posts, named or anonymous", seen == [0, 0] and "Sleep question" in text(p), seen)
        people = p.evaluate("window.AANGAN_DATA.moms.map((m) => m.nickname)")
        pages = ""
        for r in ("#nearby", "#chats", "#chat/m1", "#privacy"):
            go(p, r)
            pages += text(p)
        check("no demo moms in real mode", people and not [n for n in people if n in pages] and "DEMO" not in pages and "coming soon" not in pages.lower())
        check("privacy page describes chats", "not end-to-end encrypted" in pages and "latest 20" in pages)
        p.close()

        # Previews
        if SHOTS:
            talk = [("uB", "Hi! I saw you are in Pune too 😊"), ("uA", "Yes! We moved here in June. My little one is 2."), ("uB", "Same age as mine! Does yours nap at all these days?"),
                    ("uA", "Only if I walk the stroller round the block three times 😅"), ("uB", "Ha, I know that walk well. Would you like to come to the story time meetup on Saturday?"), ("uA", "I'd love that. See you there!")]
            NAMES["uD"] = "RainyDay"
            seed = {"hellos/uC_uA": hello("uC", "uA", 25)}
            for o in ("uB", "uD"):
                seed["hellos/%s_uA" % o] = hello(o, "uA", 300)
                seed["hellos/uA_%s" % o] = hello("uA", o, 290)
            for i, (who, t) in enumerate(talk):
                seed["chats/uA_uB/messages/s%d" % i] = {"from": who, "text": t, "createdAt": NOW - (40 - 5 * i) * MIN}
            seed["chats/uA_uB"] = {"moms": ["uA", "uB"], "lastId": "s5", "lastFrom": "uA", "lastText": talk[5][1], "lastAt": NOW - 15 * MIN}
            seed["chats/uA_uD"] = {"moms": ["uA", "uD"], "lastId": "z", "lastFrom": "uD", "lastText": "Thank you, the lullaby trick worked!", "lastAt": NOW - 3 * MIN}
            s = boot("uA", seed, "#chat/uC")
            shot(s, "hi.png")
            go(s, "#chat/uB")
            shot(s, "chat.png")
            go(s, "#chats")
            shot(s, "inbox.png")
            s.close()
        br.close()

        # Demo mode is untouched
        br = pw.chromium.launch()
        p = br.new_page(viewport={"width": 390, "height": 844})
        p.route("**/firebase-config.js*", lambda r: r.fulfill(body="", content_type="application/javascript"))
        p.on("pageerror", lambda e: errors.append(str(e)))
        p.add_init_script("localStorage.setItem('%s', JSON.stringify({onboarded: true, city: 'Pune', nearbyOn: true, profile: {nickname: 'Demo', stages: [], langs: []}}))" % STORE)
        p.goto(base + "#chats")
        p.wait_for_selector("#chats-demo-note")
        p.locator(".inbox-row").first.click()
        p.fill("#chat-text", "demo hello")
        p.click("#chat-send")
        check("demo chat still works", "demo hello" in p.inner_text("#msgs"))
        br.close()
    httpd.shutdown()
    check("no page errors", not errors, errors)
    print("RESULT:", "PASS" if all(results) else "FAIL", "%d/%d" % (sum(results), len(results)))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
