"""firestore.rules for hellos, chats, blocks and chat reports, against the real Firestore
emulator (local, no live data). Same setup as tests/meetups_rules_emulator.py:
  JAVA=/path/to/bin/java FIRESTORE_JAR=/path/to/cloud-firestore-emulator.jar python tests/chat_rules_emulator.py
Part 1 sends good and forged writes over REST. Part 2 drives two moms through the real
app.js + backend.js + Firebase SDK (downloaded from gstatic) against the same rules.
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

import meetups_rules_emulator as em
from meetups_rules_emulator import ROOT, call, check, delete, get, no, results, val, write, yes
from playwright.sync_api import sync_playwright
from screenshots import _free_port, _serve

HERE = os.path.dirname(os.path.abspath(__file__))
CHAT = "amy_bea"


def mid(n):
    return ("Msg%d" % n + "x" * 20)[:20]


def enc(v):
    return {"arrayValue": {"values": [val(x) for x in v]}} if isinstance(v, list) else val(v)


def commit(who, *docs):
    """docs: (path, data, server-time fields)."""
    return call(who, "POST", ROOT + ":commit", {"writes": [
        {"update": {"name": ROOT + "/" + p, "fields": {k: enc(v) for k, v in d.items()}},
         "updateTransforms": [{"fieldPath": f, "setToServerValue": "REQUEST_TIME"} for f in stamp]} for p, d, stamp in docs]})


def hi(who, frm, to, doc=None, **kw):
    return commit(who, ("hellos/" + (doc or frm + "_" + to), dict({"from": frm, "to": to, "name": frm.title()}, **kw), ["createdAt"]))


def msg(who, n, text="Hello", chat=CHAT, frm=None, line=None, extra=None, mtext=None):
    frm = frm or who
    m = dict({"from": frm, "text": text if mtext is None else mtext}, **(extra or {}))
    ln = dict({"moms": chat.split("_"), "lastId": mid(n), "lastFrom": frm, "lastText": text}, **(line or {}))
    return commit(who, ("chats/%s/messages/%s" % (chat, mid(n)), m, ["createdAt"]), ("chats/" + chat, ln, ["lastAt"]))


def private(who, owner, other, **kw):
    return commit(who, ("chatPrivate/%s/moms/%s" % (owner, other), kw, []))


def report(who, ids, about="bea", rid=None, **kw):
    chat = "_".join(sorted([who, about]))
    d = dict({"postId": "chat:" + chat, "reason": "Spam", "reporterUid": who, "about": about, "aboutName": about.title(), "messages": ids}, **kw)
    return commit(who, ("reports/" + (rid or "chat_%s_%s" % (chat, who)), d, ["createdAt"]))


def query(who, col, field=None, op="EQUAL", v=None, parent=""):
    q = {"from": [{"collectionId": col}]}
    if field:
        q["where"] = {"fieldFilter": {"field": {"fieldPath": field}, "op": op, "value": val(v)}}
    return call(who, "POST", ROOT + parent + ":runQuery", {"structuredQuery": q})


def rules():
    for u, city in (("amy", "pune"), ("bea", "pune"), ("cat", "pune"), ("dia", "delhi"), ("fay", "pune")):
        yes("(%s joins Nearby)" % u, write(u, "nearby/" + u, {"nickname": u.title(), "city": city, "cityKey": city}))
    yes("(seed a moderator, admin)", write("owner", "moderators/mod", {"ok": True}, ()))

    no("signed-out hi", hi(None, "amy", "bea"))
    no("forging the other mom's hi", hi("amy", "bea", "amy"))
    no("hi under a wrong id", hi("amy", "amy", "bea", doc="bea_amy"))
    no("hi to herself", hi("amy", "amy", "amy"))
    no("hi to a mom in another city", hi("amy", "amy", "dia"))
    no("hi to a mom who is not in Nearby", hi("amy", "amy", "eve"))
    no("hi from a mom who is not in Nearby", hi("eve", "eve", "amy"))
    no("hi under another nickname", hi("amy", "amy", "bea", name="Doctor"))
    no("extra field on a hi", hi("amy", "amy", "bea", note="x"))
    no("number as nickname", hi("amy", "amy", "bea", name=5))
    yes("hi to a mom in her city", hi("amy", "amy", "bea"))
    no("second hi (no repeats)", hi("amy", "amy", "bea"))
    no("deleting a hi to repeat it", delete("amy", "hellos/amy_bea"))
    yes("receiver reads it", get("bea", "hellos/amy_bea"))
    no("third mom reads a hi", get("cat", "hellos/amy_bea"))
    no("moderator reads a hi", get("mod", "hellos/amy_bea"))
    yes("app query: hellos to me", query("bea", "hellos", "to", v="bea"))
    no("listing someone else's hellos", query("cat", "hellos", "to", v="bea"))
    no("listing all hellos", query("cat", "hellos"))

    no("message after a one-sided hi (sender)", msg("amy", 1))
    no("message after a one-sided hi (receiver)", msg("bea", 1))
    no("chat line alone after a one-sided hi", commit("amy", ("chats/" + CHAT, {"moms": ["amy", "bea"], "lastId": mid(1), "lastFrom": "amy", "lastText": "x"}, ["lastAt"])))
    yes("receiver leaves Nearby", delete("bea", "nearby/bea"))
    yes("hi back still works after leaving Nearby", hi("bea", "bea", "amy"))
    yes("first message", msg("amy", 1, "Hello Bea"))
    yes("reply", msg("bea", 2, "Hello Amy"))
    yes("Hindi and emoji, 1000 characters as the browser counts them", msg("amy", 3, "न" * 998 + "🌼"))
    no("1001 characters", msg("amy", 4, "x" * 1001))
    no("empty text", msg("amy", 4, ""))
    no("only spaces", msg("amy", 4, "   "))
    no("number as text", msg("amy", 4, 7))
    no("message in the other mom's name", msg("amy", 4, frm="bea"))
    no("third mom writes in", msg("cat", 4))
    no("moderator writes in", msg("mod", 4))
    no("extra field on a message", msg("amy", 4, extra={"photo": "x"}))
    no("extra field on the chat line", msg("amy", 4, line={"n": 1}))
    no("chat line that misquotes the message", msg("amy", 4, "Nice", mtext="Rude"))
    no("adding a third mom to the chat", msg("amy", 4, line={"moms": ["amy", "bea", "cat"]}))
    no("message without its chat line", commit("amy", ("chats/%s/messages/%s" % (CHAT, mid(4)), {"from": "amy", "text": "x"}, ["createdAt"])))
    no("chat line pointing at an old message", commit("amy", ("chats/" + CHAT, {"moms": ["amy", "bea"], "lastId": mid(1), "lastFrom": "amy", "lastText": "Hello Bea"}, ["lastAt"])))
    no("chat under the reversed id", msg("amy", 4, chat="bea_amy"))
    no("editing a message", commit("amy", ("chats/%s/messages/%s" % (CHAT, mid(1)), {"from": "amy", "text": "changed"}, ["createdAt"])))
    no("deleting a message", delete("amy", "chats/%s/messages/%s" % (CHAT, mid(1))))
    no("deleting a chat", delete("amy", "chats/" + CHAT))
    for who, ok in (("amy", yes), ("bea", yes), ("cat", no), ("mod", no), (None, no)):
        ok("%s reads the chat line" % who, get(who, "chats/" + CHAT))
        ok("%s reads a message" % who, get(who, "chats/%s/messages/%s" % (CHAT, mid(1))))
        ok("%s lists the messages" % who, query(who, "messages", parent="/chats/" + CHAT))
    yes("app query: my chats", query("amy", "chats", "moms", "ARRAY_CONTAINS", "amy"))
    no("listing someone else's chats", query("cat", "chats", "moms", "ARRAY_CONTAINS", "amy"))
    no("moderator lists all chats", query("mod", "chats"))

    yes("report naming one message", report("amy", [mid(2)]))
    yes("moderator reads the reported message", get("mod", "chats/%s/messages/%s" % (CHAT, mid(2))))
    no("moderator reads an unreported message", get("mod", "chats/%s/messages/%s" % (CHAT, mid(1))))
    no("moderator lists the reported chat", query("mod", "messages", parent="/chats/" + CHAT))
    no("reported mom reads the report", get("bea", "reports/chat_%s_amy" % CHAT))
    yes("sending the report again with a newer message", report("amy", [mid(2), mid(3)]))
    no("report by a mom outside the chat", report("cat", [mid(1)], rid="chat_%s_cat" % CHAT, postId="chat:" + CHAT, about="amy"))
    no("moderator opens a chat by filing her own report", report("mod", [mid(1)], rid="chat_%s_amy" % CHAT, postId="chat:" + CHAT))
    no("moderator forges the reporter", report("mod", [mid(1)], rid="chat_%s_amy" % CHAT, postId="chat:" + CHAT, reporterUid="amy"))
    no("report under a made-up nickname", report("amy", [mid(2)], aboutName="Someone"))
    no("21 messages in a report", report("amy", [mid(i) for i in range(21)]))
    no("chat report under a random id", report("amy", [mid(2)], rid="random1"))
    yes("a post report still works", write("amy", "reports/p1", {"postId": "abc", "reason": "Spam", "reporterUid": "amy"}))
    aboutreply = {"postId": "abc", "replyId": "r1", "reason": "Spam", "reporterUid": "amy"}
    yes("a report that names a reply works", write("amy", "reports/p2", aboutreply))
    yes("... a moderator reads it", get("mod", "reports/p2"))
    no("... another mom can't", get("bea", "reports/p2"))
    no("... nor send one in someone else's name", write("bea", "reports/p3", aboutreply))
    no("... nor a signed-out visitor", write(None, "reports/p4", aboutreply))
    yes("moderator closes the report", delete("mod", "reports/chat_%s_amy" % CHAT))
    no("closed report closes the message again", get("mod", "chats/%s/messages/%s" % (CHAT, mid(2))))

    no("writing another mom's block list", private("amy", "bea", "amy", blocked=False))
    no("reading another mom's block list", get("amy", "chatPrivate/bea/moms/amy"))
    no("moderator reads a block list", get("mod", "chatPrivate/bea/moms/amy"))
    no("odd field in a block", private("bea", "bea", "amy", blocked=True, note="x"))
    no("block that is not true/false", private("bea", "bea", "amy", blocked="yes"))
    yes("bea blocks amy", private("bea", "bea", "amy", name="Amy", blocked=True))
    no("blocked mom sends a message", msg("amy", 5))
    no("the mom who blocked sends a message", msg("bea", 5))
    yes("bea unblocks", private("bea", "bea", "amy", name="Amy", blocked=False))
    yes("messages flow again", msg("amy", 5, "Back"))
    yes("cat blocks fay before any hi", private("cat", "cat", "fay", name="Fay", blocked=True))
    no("blocked mom says hi", hi("fay", "fay", "cat"))
    no("the mom who blocked says hi", hi("cat", "cat", "fay"))
    yes("cat ignores amy", private("cat", "cat", "amy", name="Amy", ignored=True))
    yes("an ignored mom's hi is accepted like any other", hi("amy", "amy", "cat"))
    no("she cannot see that she is ignored", get("amy", "chatPrivate/cat/moms/amy"))
    for p in ("postAuthors/x", "profiles/amy", "userReactions/amy/marks/x"):
        no("chat partner reads " + p, get("bea", p))


def app():
    """Two moms and a moderator in the real app, on these rules."""
    fake = open(os.path.join(HERE, "fake_firebase.js"), encoding="utf-8").read()
    real = "https://www.gstatic.com/firebasejs/10.4.0/firebase-firestore.js"
    wrap = ("import * as R from '%s?real'; export * from '%s?real';"
            "export function connectFirestoreEmulator(db, h, p) { R.connectFirestoreEmulator(db, h, %d, { mockUserToken: { sub: window.__fs.user.uid, user_id: window.__fs.user.uid } }); }") % (real, real, em.PORT)
    port = _free_port()
    httpd = _serve(port)
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def open_as(uid, nick, route="#nearby"):
            ctx = br.new_context(viewport={"width": 390, "height": 844}, service_workers="block")

            def js(r, body):
                r.fulfill(body=body, content_type="application/javascript", headers={"Access-Control-Allow-Origin": "*"})
            ctx.route("**/firebase-auth.js", lambda r: js(r, fake))
            ctx.route("**/firebase-firestore.js", lambda r: js(r, wrap))
            ctx.route("**/firebase-config.js*", lambda r: js(r, "window.FIREBASE_CONFIG = {apiKey: 'test-key', projectId: 'test'};"))
            ctx.add_init_script("window.__fs = {docs: {}, listeners: [], user: %s}; localStorage.setItem('aangan.demo.v1', %s);" % (
                json.dumps({"uid": uid, "providerData": [{"providerId": "google.com"}]}),
                json.dumps(json.dumps({"onboarded": True, "memberUid": uid, "city": "Agra", "profile": {"nickname": nick, "stages": [], "langs": []}}))))
            call("owner", "PATCH", ROOT + "/profiles/" + uid, {"fields": {"nickname": val(nick), "city": val("Agra")}})
            page = ctx.new_page()
            page.set_default_timeout(20000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept())
            page.goto("http://127.0.0.1:%d/index.html?emu=1%s" % (port, route))
            return page

        def says(p, t):
            p.wait_for_function("(t) => document.querySelector('#screen').innerText.includes(t)", arg=t)

        def toast(p, t):
            p.wait_for_function("(t) => document.querySelector('#toast').textContent.includes(t)", arg=t)

        g, h = open_as("g1", "MangoMom"), open_as("h1", "TulipTara")
        for p in (g, h):
            p.click("#nearby-toggle")
            toast(p, "shown in Nearby")
        g.locator("article.mom", has_text="TulipTara").locator("[data-act='hi']").click()
        toast(g, "Hi sent")
        h.evaluate("location.hash = '#chats'")
        says(h, "MangoMom said hi")
        h.locator("[data-act='hi']").click()
        h.locator("#chat-text").wait_for()
        g.evaluate("location.hash = '#chat/h1'")
        g.locator("#chat-text").wait_for()
        for i in range(3):
            g.fill("#chat-text", "Message %d" % i)
            g.click("#chat-send")
            h.wait_for_function("(t) => document.querySelector('#msgs').innerText.includes(t)", arg="Message %d" % i)
            g.wait_for_function("document.querySelector('#chat-text').value === ''")
        got = [t.split("\n")[0] for t in h.locator(".msg.them").all_inner_texts()]
        check("app: messages arrive live and in order", [t[:9] for t in got] == ["Message 0", "Message 1", "Message 2"], got)
        h.wait_for_timeout(800)
        check("app: read mark saved, private to her", get("h1", "chatPrivate/h1/moms/g1")[0] == 200 and "readAt" in get("h1", "chatPrivate/h1/moms/g1")[1])
        h.click("#chat-menu")
        h.click("#chat-report")
        h.locator("[data-act='chat-report-send']").first.click()
        toast(h, "moderator will review")
        m = open_as("mod", "ModMom", "#mod")
        says(m, "Message 2")
        check("app: moderator reads the reported messages", "Private chat with MangoMom" in m.inner_text("#screen"))
        m.click("[data-act='mod-keep']")
        toast(m, "Report dismissed")
        h.click("#chat-menu")
        h.click("#chat-block")
        says(h, "You blocked MangoMom")
        g.fill("#chat-text", "Are you there?")
        g.click("#chat-send")
        toast(g, "can't be delivered")
        check("app: the server refuses a blocked mom and her text is kept", g.input_value("#chat-text") == "Are you there?" and "Are you there?" not in g.inner_text("#msgs"))
        check("app: no page errors", not errors, errors)
        br.close()
    httpd.shutdown()


def main():
    java, jar = os.environ.get("JAVA"), os.environ.get("FIRESTORE_JAR")
    if not java or not jar:
        print("NOT RUN: set JAVA and FIRESTORE_JAR (see the top of this file)")
        return 2
    emu = subprocess.Popen([java, "-jar", jar, "--host=127.0.0.1", "--port=%d" % em.PORT, "--rules=" + os.path.join(HERE, "..", "firestore.rules")],
                           stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/" % em.PORT, timeout=1)
                break
            except OSError:
                time.sleep(0.2)
        assert emu.poll() is None, "the emulator did not start"
        rules()
        app()
    finally:
        emu.terminate()
        emu.wait()
    print("%d/%d passed" % (sum(results), len(results)))
    return 0 if results and all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
