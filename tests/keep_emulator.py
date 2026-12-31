"""What a mom must not lose, in the real app against the local emulator: who she blocked, what
she hid and saved, her own anonymous posts, unsent words, a half-filled meetup; and the reply count.

  python tests/keep_emulator.py [--app DIR] [--only PARTS]     DIR: app files to test (default: this checkout)

Uses the harness of e2e_all_emulator.py (stand-in Google window, live Firebase blocked) and this
checkout's firestore.rules. Bela starts on the version that is live now (e.LIVE). Exit 1 on a failure.
"""
import asyncio
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import urllib.request
from datetime import datetime, timedelta

import chat_rules_emulator as c
import e2e_all_emulator as e
import meetups_rules_emulator as em
from meetups_rules_emulator import ROOT, call, check, get, no, val, write, yes
from playwright.async_api import async_playwright

NEW = sys.argv[sys.argv.index("--app") + 1] if "--app" in sys.argv else e.APP
READY = "window.Backend && Backend.isReal && Backend.user && Backend.posts && Backend.posts.length"
RULES = os.path.join(tempfile.mkdtemp(), "firestore.rules")
LISTS = {"blocked": ["Priya"], "hidden": ["p1"], "saved": ["p2"]}


def lists(who, owner, data=None, extra=None):
    f = {k: {"arrayValue": {"values": [val(x) for x in v]}} for k, v in (data or LISTS).items()}
    return call(who, "PATCH", ROOT + "/userPrivate/" + owner, {"fields": dict(f, **(extra or {}))})


def post(who, pid, anon=False, **kw):
    d = dict({"anon": anon, "title": "Title", "body": "b", "replyCount": 0}, **({} if anon else {"uid": who, "author": "A"}), **kw)
    docs = [("posts/" + pid, d, ["createdAt"])] + ([("postAuthors/" + pid, {"uid": who}, ["createdAt"])] if anon else [])
    return c.commit(who, *docs)


def reply(who, pid, rid):
    return c.commit(who, ("posts/%s/replies/%s" % (pid, rid), {"uid": who, "author": "A", "anon": False, "body": "x"}, ["createdAt"]))


def gone(who, pid, to, name, *deleted):
    return call(who, "POST", ROOT + ":commit", {"writes": [{"delete": "%s/posts/%s/replies/%s" % (ROOT, pid, r)} for r in deleted] + [
        {"update": {"name": ROOT + "/posts/" + pid, "fields": {"replyCount": val(to), "lastGone": val(name)}}, "updateMask": {"fieldPaths": ["replyCount", "lastGone"]}}]})


def counted(who, pid, to, *rids):
    """The current app's reply: the +1 in the same write names it."""
    return call(who, "POST", ROOT + ":commit", {"writes": [
        {"update": {"name": "%s/posts/%s/replies/%s" % (ROOT, pid, r), "fields": {k: val(v) for k, v in {"uid": who, "author": "A", "anon": False, "body": "x", "counted": True}.items()}},
         "updateTransforms": [{"fieldPath": "createdAt", "setToServerValue": "REQUEST_TIME"}]} for r in rids] + [
        {"update": {"name": ROOT + "/posts/" + pid, "fields": {"replyCount": val(to), "lastReply": val(rids[-1])}}, "updateMask": {"fieldPaths": ["replyCount", "lastReply"]}}]})


def rules():
    yes("(seed a moderator, admin)", write("owner", "moderators/mod", {"ok": True}, ()))
    yes("she writes her own lists", lists("amy", "amy"))
    yes("she reads them", get("amy", "userPrivate/amy"))
    for who, name in (("bea", "another mom"), ("mod", "a moderator"), (None, "a signed-out visitor")):
        no(name + " reads her lists", get(who, "userPrivate/amy"))
        no(name + " writes her lists", lists(who, "amy"))
        no(name + " deletes her lists", em.delete(who, "userPrivate/amy"))
        no(name + " lists everyone's", c.query(who, "userPrivate"))
        no(name + " searches everyone's for a post", c.query(who, "userPrivate", "saved", "ARRAY_CONTAINS", "p2"))
        no(name + " searches by collection group", call(who, "POST", ROOT + ":runQuery", {"structuredQuery": {"from": [{"collectionId": "userPrivate", "allDescendants": True}]}}))
    yes("she deletes her own lists", em.delete("amy", "userPrivate/amy"))
    no("an extra field in her lists", lists("amy", "amy", extra={"note": val("x")}))
    no("a list that is not a list", lists("amy", "amy", {"blocked": [], "hidden": []}, {"saved": val("x")}))
    no("2001 entries", lists("amy", "amy", dict(LISTS, saved=["p%d" % i for i in range(2001)])))

    yes("anonymous post", post("amy", "quiet", True))
    yes("its author asks if it is hers", get("amy", "postAuthors/quiet"))
    for who, name in (("bea", "another mom"), (None, "a signed-out visitor")):
        no(name + " asks who wrote an anonymous post", get(who, "postAuthors/quiet"))
        no(name + " lists the author records", c.query(who, "postAuthors"))
        no(name + " searches the author records", c.query(who, "postAuthors", "uid", v="amy"))
    a, b = get("bea", "postAuthors/quiet"), get("bea", "postAuthors/nosuchpost")
    check("the refusal is the same as for a post that doesn't exist", a[0] == b[0] == 403, (a, b))

    no("the same anonymous post a second time", post("amy", "quiet", True))
    yes("named post", post("amy", "open"))
    no("the same named post a second time", post("amy", "open"))
    yes("reply r1, counted", counted("bea", "open", 1, "r1"))
    for r in ("r2",):
        yes("old app: reply " + r, reply("bea", "open", r))
        yes("old app: count up", call("bea", "POST", ROOT + ":commit", {"writes": [{"transform": {"document": ROOT + "/posts/open", "fieldTransforms": [{"fieldPath": "replyCount", "increment": val(1)}]}}]}))
    no("the same reply a second time", reply("bea", "open", "r1"))
    no("count down with nothing deleted", gone("bea", "open", 1, "r1"))
    no("count down naming a reply that never was", gone("bea", "open", 1, "zz"))
    no("count down by two", gone("bea", "open", 0, "r1", "r1"))
    no("deleting another mom's reply", gone("cat", "open", 1, "r1", "r1"))
    yes("her reply deleted and the count down by one", gone("bea", "open", 1, "r1", "r1"))
    no("the same deletion counted again", gone("bea", "open", 0, "r1"))
    no("count down for a reply that never proved it was counted", gone("bea", "open", 0, "r2", "r2"))
    no("a reply that says it was counted without the +1", c.commit("bea", ("posts/open/replies/r3", {"uid": "bea", "author": "A", "anon": False, "body": "x", "counted": True}, ["createdAt"])))
    no("two counted replies with a single +1", counted("bea", "open", 2, "r4", "r5"))
    no("a backdated reply", c.commit("bea", ("posts/open/replies/r6", {"uid": "bea", "author": "A", "anon": False, "body": "x", "createdAt": datetime(2020, 1, 1)}, [])))
    yes("old app: reply deleted, count left alone", em.delete("bea", "posts/open/replies/r2"))
    yes("(a reply from before these rules, admin)", c.commit("owner", ("posts/open/replies/r7", {"uid": "bea", "author": "A", "anon": False, "body": "x", "createdAt": datetime(2026, 11, 1)}, [])))
    yes("a reply from before these rules deleted and the count down by one", gone("bea", "open", 0, "r7", "r7"))


async def part(name, fn):
    if "--only" in sys.argv and name != "carry over" and name not in sys.argv[sys.argv.index("--only") + 1].split(","):
        return
    e.step[0] = name
    try:
        await fn()
    except Exception as x:
        check("%s: ran to the end" % name, False, repr(x).split("Call log")[0] + " ".join(t for t in traceback.format_tb(x.__traceback__) if "keep_emulator" in t)[-400:])


SAID = []  # what the app said in pop-ups since it was last opened


async def reopen(m, online=True):
    """The app is closed and opened again."""
    await m.page.close()
    if online:
        await m.ctx.set_offline(False)
    m.page = await m.ctx.new_page()
    m.page.set_default_timeout(9000)
    del SAID[:]

    def answer(d):
        SAID.append(d.message)
        asyncio.ensure_future(d.accept())
    m.page.on("dialog", answer)
    await m.page.goto(m.base + "/index.html?emu=1#home")
    await m.page.wait_for_function(READY)


async def menu(m, sel):
    await m.click(sel)
    await m.page.locator("#sheet [data-act='sheet-close']").wait_for()
    t = await m.text("#sheet")
    await m.click("#sheet [data-act='sheet-close']")
    return t


async def copies(title):
    return (await e.rest(c.query, "owner", "posts", "title", v=title))[1].count('"fields"')


async def story(browser, live, folder):
    link = os.path.join(folder, "site")
    os.symlink(live, link)
    base = e.serve(NEW)
    a, b, t = e.Phone("Asha", base), e.Phone("Bela", e.serve(link)), e.Phone("Chitra", base)
    await asyncio.gather(a.open(browser, e.ASHA), b.open(browser, e.BELA), t.open(browser, e.CHITRA))
    await asyncio.gather(a.join("MangoAsha", "Pune"), b.join("TulipBela", "Pune"), t.join("NeemChitra", "Pune"))
    p = {"blocked": await a.ask("From a mom she blocks", "x", False), "hidden": await t.ask("One she hides", "x", False), "saved": await t.ask("One she saves", "x", False)}

    async def feed(m, who):
        await m.go("#home")
        await m.page.wait_for_function(READY)
        await m.page.locator("#post-" + p["saved"]).wait_for()
        await m.page.wait_for_timeout(300)
        n = [await m.page.locator("#post-" + p[k]).count() for k in ("blocked", "hidden")]
        check(who + ": the mom she blocked and the post she hid stay out of her feed", n == [0, 0], n)
        tab = await m.text("[data-act='home-seg'][data-v='saved']")
        check(who + ": her Saved list is there", "(1)" in tab, tab)
        got = await menu(m, "#post-%s [data-act='post-menu']" % p["mine"])
        check(who + ": she can edit and delete her own anonymous post", "Edit post" in got and "Delete post" in got, got)
        await m.go("#q/" + p["saved"])
        await m.has(".answers", "Quiet reply")
        got = await menu(m, "#answer-%s [data-act='answer-menu']" % p["reply"])
        check(who + ": ... and her own anonymous reply", "Delete reply" in got, got)

    async def signout(m):
        await m.go("#me")
        await m.click("#sign-out")
        await m.toast("Signed out")
        await m.page.locator("#google-signin").wait_for()

    async def carry():
        await b.page.locator("#post-" + p["saved"]).wait_for()
        p["mine"] = await b.ask("Quiet question", "mine", True)
        await b.reply(p["saved"], "Quiet reply", anon=True)
        p["reply"] = (await b.page.locator(".answers article").first.get_attribute("id"))[7:]
        await b.reply(p["saved"], "Old app reply")
        await b.click(".answers article:last-child [data-act='answer-menu']")
        await b.click("#answer-delete")
        await b.toast("Reply deleted")
        check("live version, new rules: deleting a reply works", True)
        await b.go("#home")
        await b.click("#post-%s [data-act='toggle-save']" % p["saved"])
        await b.click("#post-%s [data-act='post-menu']" % p["hidden"])
        await b.click("[data-act='hide-post']")
        await b.click("#post-%s [data-act='post-menu']" % p["blocked"])
        await b.click("[data-act='block']")
        await b.toast("is blocked")
        os.unlink(link)
        os.symlink(NEW, link)
        await reopen(b)
        await b.page.wait_for_timeout(700)
        r = await e.rest(get, e.BELA, "userPrivate/" + e.BELA)
        check("first load of the new version carries over what is on her phone", all(x in r[1] for x in ("MangoAsha", p["hidden"], p["saved"])), r)
        check("... and her private lists don't say which anonymous post is hers", p["mine"] not in r[1] and p["reply"] not in r[1], r)
        await feed(b, "after the update")
    await part("carry over", carry)

    async def same_phone():
        await signout(b)
        await b.page.evaluate("(g) => { localStorage['mine'] = localStorage['test.google']; localStorage['test.google'] = g; }", e.Phone.google(e.CHITRA))
        await b.click("#google-signin")
        await b.says("NeemChitra")
        await b.page.locator("#post-" + p["blocked"]).wait_for()
        await b.page.wait_for_timeout(500)
        kept = await b.page.evaluate("localStorage['aangan.demo.v1']")
        r = await e.rest(get, e.CHITRA, "userPrivate/" + e.CHITRA)
        found = [x for x in ("MangoAsha", "TulipBela", p["hidden"], p["saved"]) if x in kept + r[1]]
        check("shared phone: the next mom gets none of her lists, on screen, on the phone or in her account", not found and "(1)" not in await b.text("[data-act='home-seg'][data-v='saved']"), (found, kept[:300], r))
        got = await menu(b, "#post-%s [data-act='post-menu']" % p["mine"])
        check("shared phone: ... and no edit or delete on her anonymous post", "Delete" not in got and "Report" in got, got)
        await signout(b)
        await b.page.evaluate("""(id) => { localStorage['test.google'] = localStorage['mine']; window.__flash = 0;
          new MutationObserver(() => { if (document.getElementById('post-' + id)) window.__flash++; }).observe(document.querySelector('#screen'), { childList: true, subtree: true }); }""", p["blocked"])
        await b.click("#google-signin")
        await b.says("TulipBela")
        await feed(b, "signed out and in again")
        check("signed out and in again: the blocked mom never flashes up", await b.page.evaluate("window.__flash") == 0)
    await part("same phone", same_phone)

    async def second_phone():
        d = await e.Phone("Bela's new phone", base).open(browser, e.BELA, signed_in=True)
        await feed(d, "a new phone")
        await d.go("#me")
        await d.click("[data-act='blocked-list']")
        await d.click("[data-act='unblock']")
        await d.toast("Unblocked")
        await d.page.wait_for_timeout(600)
        await reopen(b)
        await b.page.locator("#post-" + p["blocked"]).wait_for()
        r = await e.rest(get, e.BELA, "userPrivate/" + e.BELA)
        check("unblocking on one phone holds on the other", "MangoAsha" not in r[1] and p["saved"] in r[1], r)
        # The session ended without the sign-out button, then another mom signed in.
        await d.page.evaluate("(g) => { localStorage['test.signedin'] = g; }", e.Phone.google(e.ASHA))
        await reopen(d)
        await d.page.wait_for_timeout(700)
        kept = await d.page.evaluate("localStorage['aangan.demo.v1']")
        r = await e.rest(get, e.ASHA, "userPrivate/" + e.ASHA)
        check("another account without a sign-out in between: nothing passes over", "TulipBela" not in kept and p["saved"] not in kept + r[1], (kept[:300], r))
    await part("second phone", second_phone)

    async def drafts():
        await a.go("#ask")
        await a.ctx.set_offline(True)
        await a.page.fill("#ask-title", "Written with no signal")
        await a.page.fill("#ask-body", "Every word")
        anon = await a.page.get_attribute("[data-act='ask-anon']", "aria-checked")
        await a.click("[data-act='ask-anon']")
        await reopen(a)  # closed right after the switch, before any tap on Post
        await a.go("#ask")
        got = [await a.page.input_value("#ask-body"), await a.page.get_attribute("[data-act='ask-anon']", "aria-checked")]
        check("closed right after switching anonymous: words and choice are kept", got == ["Every word", "false" if anon == "true" else "true"], got)
        await a.ctx.set_offline(True)
        t0 = time.time()
        await a.click("#ask-post")
        try:
            await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('saved on this phone')", timeout=25000)
            check("no signal: she is told it is not sent and her words are saved (%.0f s)" % (time.time() - t0), await a.page.is_enabled("#ask-post"))
        except Exception as x:
            check("no signal: she is told it is not sent and her words are saved", False, repr(x)[:80])
        await a.ctx.set_offline(False)
        await a.page.wait_for_timeout(2500)
        check("signal back: it does not send itself", await copies("Written with no signal") == 0)
        await reopen(a)
        await a.go("#ask")
        got = [await a.page.input_value("#ask-title"), await a.page.input_value("#ask-body"), await a.page.get_attribute("[data-act='ask-anon']", "aria-checked")]
        check("app closed and opened: the draft is back, anonymous choice included", got == ["Written with no signal", "Every word", "false" if anon == "true" else "true"], got)
        check("app closed and opened: nothing was sent", await copies("Written with no signal") == 0)
        await a.page.fill("#ask-title", "Written with no signal")
        await a.click("#ask-post")
        await a.page.wait_for_function("location.hash.startsWith('#q/')")
        await reopen(a)
        await a.go("#ask")
        n = await copies("Written with no signal")
        check("sent once, and the draft is cleared", n == 1 and not await a.page.input_value("#ask-title"), n)
    await part("post draft", drafts)

    async def lost_answer():
        hits = []

        async def lose(r):  # the server gets it; the phone never hears back
            hits.append(1)
            if len(hits) == 1:
                await r.fetch()
            await r.abort()
        await a.ctx.route("**/*:commit*", lose)
        await a.go("#ask")
        await a.page.fill("#ask-title", "Answer got lost")
        await a.click("#ask-post")
        await a.page.wait_for_timeout(1500)
        await a.ctx.unroute("**/*:commit*", lose)
        await a.page.close()
        await reopen(a)
        await a.page.wait_for_timeout(500)
        await a.go("#ask")
        left = await a.page.input_value("#ask-title")
        if left:
            await a.click("#ask-post")
            await a.page.wait_for_function("location.hash.startsWith('#q/')")
        n = await copies("Answer got lost")
        check("the post arrived but the answer was lost: no second copy", hits and n == 1 and not left, (hits, n, left))
    await part("lost answer", lost_answer)

    async def changed_since():
        """The first try lands, the answer is lost, and she changes it before trying again."""
        said = []
        a.page.on("dialog", lambda d: said.append(d.message))
        for title, relisten in (("Named first try", False), ("Second first try", True)):
            hits = []
            del said[:]

            async def lose(r):
                hits.append(1)
                if len(hits) == 1:
                    await r.fetch()
                    await a.ctx.set_offline(True)
                await r.abort()
            await a.go("#ask")
            await a.page.fill("#ask-title", title)
            if await a.page.get_attribute("[data-act='ask-anon']", "aria-checked") == "true":
                await a.click("[data-act='ask-anon']")
            await a.page.evaluate("() => { Backend._unsubPosts(); }")  # the feed is not listening meanwhile
            await a.ctx.route("**/*:commit*", lose)
            await a.click("#ask-post")
            await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('Not sent.')", timeout=45000)
            await a.ctx.unroute("**/*:commit*", lose)
            await a.ctx.set_offline(False)
            first = await copies(title)
            await a.page.fill("#ask-body", "Changed since")
            await a.click("[data-act='ask-anon']")
            if relisten:
                await reopen(a)
                await a.page.wait_for_timeout(700)
                await a.go("#ask")
            else:
                await a.click("#ask-post")
                await a.page.wait_for_timeout(1500)
            got = [await a.page.evaluate("location.hash"), await a.page.input_value("#ask-title"), await a.page.input_value("#ask-body"), await a.page.get_attribute("[data-act='ask-anon']", "aria-checked")]
            how = "the feed shows it" if relisten else "she taps Post again"
            check("first try landed unseen, she went anonymous, %s: the named one is taken down, she is told, new version kept" % how,
                  first == 1 and got == ["#ask", title, "Changed since", "true"] and any("so we took it down" in x for x in said + SAID) and await copies(title) == 0, (first, got, said, SAID))
            await a.click("#ask-post")
            await a.page.wait_for_function("location.hash.startsWith('#q/')")
            new = await e.fields("posts/" + (await a.page.evaluate("location.hash"))[3:])
            check("... and sending it really is anonymous, and the only copy", new.get("anon") in (True, "true") and "uid" not in new and new.get("body") == "Changed since" and await copies(title) == 1, new)
        hits = []

        async def lose_reply(r):
            hits.append(1)
            if len(hits) == 1:
                await r.fetch()
                await a.ctx.set_offline(True)
            await r.abort()
        await a.go("#q/" + p["hidden"])
        await a.page.locator("#reply-text").wait_for()
        await a.page.fill("#reply-text", "First reply")
        await a.page.evaluate("() => { Backend._unsubReplies(); }")
        await a.ctx.route("**/*:commit*", lose_reply)
        await a.click("#reply-send")
        await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('Not sent.')", timeout=45000)
        await a.ctx.unroute("**/*:commit*", lose_reply)
        await a.page.fill("#reply-text", "Second thoughts")
        await reopen(a)
        await a.go("#q/" + p["hidden"])
        await a.has(".answers", "First reply")
        await a.page.wait_for_timeout(300)
        got = await a.page.input_value("#reply-text")
        check("a reply landed unseen and she rewrote it: told so, new words kept", got == "Second thoughts" and any("first try did go out" in x for x in SAID), (got, SAID))
        await a.click("#reply-send")
        await a.has(".answers", "Second thoughts")
        n = (await e.fields("posts/" + p["hidden"]))["replyCount"]
        check("... and both are counted once each", int(n) == 2, n)
    await part("changed since", changed_since)

    async def mid_send():
        """She changes it, goes anonymous or empties the box while the first, named try is on its way.
        A named one must not stay up once she has chosen anonymous."""
        async def lost(r):
            await r.abort()
        pid = await a.ask("One for slow replies", "x", False)
        for box, send, anon, path in (("#ask-body", "#ask-post", "ask-anon", "#ask"), ("#reply-text", "#reply-send", "reply-anon", "#q/" + pid)):
            for how in ("lands", "fails", "app closed", "emptied", "words only", "stuck"):
                what, go, held = "%s, %s: " % (path[:4], how), asyncio.Event(), []
                old, new = "Old %s %s" % (path[:2], how), "New %s %s" % (path[:2], how)

                async def slow(r):
                    held.append(1)
                    try:
                        if how in ("app closed", "emptied") and len(held) == 1:
                            await r.fetch()
                        await go.wait()
                        if how == "stuck" and len(held) == 1:
                            await a.ctx.route("**/*:commit*", lost)  # it lands; taking it down fails
                        await (r.continue_() if how in ("lands", "words only", "stuck") else r.abort())
                    except Exception:
                        pass

                async def anonymous(on):
                    if await a.page.get_attribute("[data-act='%s']" % anon, "aria-checked") != on:
                        await a.click("[data-act='%s']" % anon)

                async def sent(text):
                    r = await e.rest(c.query, "owner", "posts" if path == "#ask" else "replies", "body", v=text, **({} if path == "#ask" else {"parent": "/posts/" + pid}))
                    return r[1].count('"fields"'), '"uid"' in r[1]
                await reopen(a)
                await a.go(path)
                await a.page.locator(box).wait_for()
                if path == "#ask":
                    await a.page.fill("#ask-title", "Slow one " + how)
                await anonymous("false")
                await a.page.fill(box, old)
                await a.page.evaluate("() => { Backend._unsubPosts(); Backend._unsubReplies && Backend._unsubReplies(); }")
                await a.ctx.route("**/*:commit*", slow)
                await a.click(send)
                await a.page.wait_for_timeout(700)
                if how != "emptied":
                    await a.page.fill(box, new)
                    await anonymous("true")
                    if how == "words only":  # she changes her mind back: only the words differ
                        await anonymous("false")
                    said = await a.page.evaluate("document.querySelector('#toast').textContent")
                    check(what + "told at the switch that the first is going out with her name", "still being sent with your name" in said, said)
                if how == "app closed":
                    await a.page.close()
                    go.set()
                    await reopen(a)
                elif how == "fails" or how == "emptied":
                    await a.ctx.set_offline(True)
                go.set()
                if how in ("fails", "emptied"):
                    await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('Not sent.')", timeout=45000)
                if how == "stuck":
                    for _ in range(60):
                        if SAID:
                            break
                        await a.page.wait_for_timeout(500)
                    check(what + "taking it down fails: she is told it is still up", any("couldn't take it down" in x for x in SAID) and (await sent(old))[0] == 1, SAID)
                    await a.ctx.unroute("**/*:commit*", lost)
                    await a.ctx.unroute("**/*:commit*", slow)
                    await a.click(send)
                await a.ctx.unroute("**/*:commit*", slow)
                await a.ctx.set_offline(False)
                if how == "emptied":
                    if path == "#ask":
                        await a.page.fill("#ask-title", "")
                    await a.page.fill(box, "")
                    if path == "#ask":
                        await a.page.fill("#ask-title", "Slow one again")
                    await a.page.fill(box, new)
                    await anonymous("true")
                    await a.click(send)
                await a.page.wait_for_timeout(1500)
                if how == "app closed":  # before she goes anywhere near that post or the form
                    got = (await sent(old))[0]
                    check(what + "opening the app is enough: taken down and told", got == 0 and any("so we took it down" in x for x in SAID), (got, SAID))
                    await a.go(path)
                    await a.page.wait_for_timeout(700)
                got = [await a.page.input_value(box) if await a.page.locator(box).count() else None, (await sent(old))[0], (await sent(new))[0]]
                told = any(("did go out with your name on it" if how == "words only" else "so we took it down") in x for x in SAID)
                check(what + "her new words are kept, unsent; no named one is left up once she chose anonymous, and she is told", got == [new, int(how == "words only"), 0] and told == (how != "fails"), (got, SAID))
                await a.click(send)
                await a.page.wait_for_timeout(1500)
                check(what + "her next tap sends them once, as she chose", await sent(new) == (1, how == "words only"), await sent(new))
        left = (await e.rest(c.query, "owner", "replies", parent="/posts/" + pid))[1].count('"fields"')
        n = (await e.fields("posts/" + pid))["replyCount"]
        check("mid-send replies: the count is the replies that are up", int(n) == left == 7, (n, left))
    await part("mid send", mid_send)

    async def named_id():
        """What her named try leaves behind: signal back, a return to the app, a delete by hand,
        a sign-out, a new default. The anonymous version never gets the named one's id."""
        pid = await a.ask("One for named ids", "x", False)

        async def default(on):
            """Set "anonymous by default" and wait until her account has it. Returns what it was."""
            await a.go("#home")
            await a.go("#me")
            sw = a.page.locator("[data-act='toggle-anon-default']")
            was = await sw.get_attribute("aria-checked")
            if was != on:
                await sw.click()
                for _ in range(40):
                    if str((await e.fields("profiles/" + e.ASHA)).get("anonByDefault")).lower() == on:
                        break
                    await a.page.wait_for_timeout(200)
            return was
        dflt = await default("false")
        for post_ in (True, False):
            box, send, anon, path, kind = ("#ask-body", "#ask-post", "ask-anon", "#ask", "post") if post_ else ("#reply-text", "#reply-send", "reply-anon", "#q/" + pid, "reply")

            async def up(text):
                r = await e.rest(c.query, "owner", "posts" if post_ else "replies", "body", v=text, **({} if post_ else {"parent": "/posts/" + pid}))
                return [d["document"]["name"].split("/")[-1] for d in json.loads(r[1]) if "document" in d]

            async def named(text, answer="lost"):
                """A named try is on the server; the phone hears nothing (lost) or not yet (held)."""
                go, hits = asyncio.Event(), []

                async def hold(r):
                    hits.append(1)
                    try:
                        if answer == "lost":
                            if len(hits) == 1:
                                await r.fetch()
                                await a.ctx.set_offline(True)
                            return await r.abort()
                        await go.wait()
                        await r.continue_()
                    except Exception:
                        pass
                await reopen(a)
                await a.go(path)
                await a.page.locator(box).wait_for()
                if post_:
                    await a.page.fill("#ask-title", "Named id " + text)
                if await a.page.get_attribute("[data-act='%s']" % anon, "aria-checked") == "true":
                    await a.click("[data-act='%s']" % anon)
                await a.page.fill(box, text)
                await a.page.evaluate("() => { Backend._unsubPosts(); Backend._unsubReplies && Backend._unsubReplies(); }")
                await a.ctx.route("**/*:commit*", hold)
                await a.click(send)
                if answer == "lost":
                    await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('Not sent.')", timeout=45000)
                    await a.ctx.unroute("**/*:commit*", hold)
                else:
                    await a.page.wait_for_timeout(500)

                async def release():
                    go.set()
                    await a.page.wait_for_timeout(100)
                    await a.ctx.unroute("**/*:commit*", hold)
                return release

            async def wait_gone(text):
                for _ in range(40):
                    if not await up(text) and any("so we took it down" in x for x in SAID):
                        break
                    await a.page.wait_for_timeout(250)
                return await up(text), list(SAID)

            async def lost(r):
                await r.abort()

            # She is elsewhere in the app when the signal is back, or when she returns to it.
            for how in ("signal back", "back in the app"):
                text = "%s %s" % (kind, how)
                await named(text)
                await a.click("[data-act='%s']" % anon)
                await a.go("#me")
                if how == "back in the app":
                    await a.page.evaluate("() => { window.addEventListener('online', (x) => x.stopImmediatePropagation(), true); }")
                await a.ctx.set_offline(False)
                if how == "back in the app":
                    await a.page.wait_for_timeout(300)
                    await a.page.evaluate("() => { window.dispatchEvent(new Event('focus')); }")
                left, said = await wait_gone(text)
                check("%s, %s, not on that screen: the named one is taken down and she is told" % (kind, how), not left and any("so we took it down" in x for x in said), (left, said))
                await a.go(path)
                await a.page.locator(box).wait_for()
                await a.page.fill(box, "")
                if post_:
                    await a.page.fill("#ask-title", "")

            # Taking it down fails; she deletes it by hand (or the delete works and its answer is lost).
            for how in ("deleted by hand", "delete answer lost"):
                text = "%s %s" % (kind, how)
                release = await named(text, "held")
                await a.click("[data-act='%s']" % anon)
                await a.ctx.route("**/*:commit*", lost)
                await release()
                for _ in range(80):
                    if any("couldn't take it down" in x for x in SAID):
                        break
                    await a.page.wait_for_timeout(250)
                old = await up(text)
                check("%s, %s: first she is told it is still up" % (kind, how), len(old) == 1 and any("couldn't take it down" in x for x in SAID), (old, SAID))
                await a.ctx.unroute("**/*:commit*", lost)
                if not old:
                    continue
                if post_:
                    await b.reply(old[0], "Dear MangoAsha")
                hits = []

                async def lose(r):
                    hits.append(1)
                    if len(hits) == 1:
                        await r.fetch()
                    await r.abort()
                if how == "delete answer lost":
                    await a.ctx.route("**/*:commit*", lose)
                call_ = "Backend.deletePost('%s')" % old[0] if post_ else "Backend.deleteReply('%s', '%s')" % (pid, old[0])
                if how == "delete answer lost":
                    await a.page.evaluate("() => %s.catch(() => 0)" % call_)
                    await a.ctx.unroute("**/*:commit*", lose)
                else:
                    await a.page.evaluate("(p) => { location.hash = '#q/' + p; }", old[0] if post_ else pid)
                    if post_:
                        await a.page.locator("#post-%s [data-act='post-menu']" % old[0]).first.click()
                        await a.click("[data-act='post-delete']")
                        await a.toast("Post deleted")
                    else:
                        for _ in range(2):  # draws the screen again; listening again would let the app take it down first
                            await a.click("[data-act='reply-anon']")
                        await a.click("#answer-%s [data-act='answer-menu']" % old[0])
                        await a.click("#answer-delete")
                        await a.toast("Reply deleted")
                await a.go(path)
                await a.page.locator(box).wait_for()
                kept = [await a.page.input_value(box), await a.page.get_attribute("[data-act='%s']" % anon, "aria-checked")]
                for _ in range(2):  # the first tap may only tell her the named one is off
                    if not await up(text) and await a.page.locator(send).count():
                        await a.click(send)
                        await a.page.wait_for_timeout(1500)
                new = await up(text)
                check("%s, %s: her anonymous version goes out once, under a new id" % (kind, how), kept == [text, "true"] and len(new) == 1 and new != old, (kept, old, new))
                if post_ and new:
                    r = await e.rest(c.query, "owner", "replies", parent="/posts/" + new[0])
                    check("post, %s: ... with none of the replies to the named one" % how, "Dear MangoAsha" not in r[1], r)

            # Signing out while the named try is on its way and she has chosen anonymous.
            for how in ("works", "fails"):
                text = "%s sign-out %s" % (kind, how)
                release = await named(text, "held")
                await a.click("[data-act='%s']" % anon)
                await a.go("#me")
                await a.click("#sign-out")
                await a.page.wait_for_timeout(300)
                if how == "fails":
                    await a.ctx.route("**/*:commit*", lost)
                await release()
                await a.page.locator("#google-signin").wait_for(timeout=20000)
                left = await up(text)
                ok = not left and any("so we took it down" in x for x in SAID) if how == "works" else len(left) == 1 and any("your first try may be up with your name" in x for x in SAID)
                check("%s, signing out mid-send, taking it down %s: %s" % (kind, how, "it is off first" if how == "works" else "she is asked before she leaves"), ok, (left, SAID))
                await a.ctx.unroute("**/*:commit*", lost)
                await a.click("#google-signin")
                await a.says("MangoAsha")

        # "Anonymous by default" changed while a named post is on its way.
        for how in ("default on", "switched, then default on and off"):
            text = "Post, " + how
            post_ = True

            async def up(text):
                r = await e.rest(c.query, "owner", "posts", "body", v=text)
                return [d["document"]["name"].split("/")[-1] for d in json.loads(r[1]) if "document" in d]
            go = asyncio.Event()

            async def hold(r):
                await go.wait()
                await r.continue_()
            await reopen(a)
            await default("false")
            await a.go("#ask")
            await a.page.fill("#ask-title", "Default changed")
            await a.page.fill("#ask-body", text)
            if await a.page.get_attribute("[data-act='ask-anon']", "aria-checked") == "true":
                await a.click("[data-act='ask-anon']")
            await a.ctx.route("**/*:commit*", hold)
            await a.click("#ask-post")
            await a.page.wait_for_timeout(500)
            if how != "default on":
                await a.click("[data-act='ask-anon']")
            await a.go("#me")
            await a.click("[data-act='toggle-anon-default']")
            await a.page.wait_for_timeout(500)
            told = await a.page.evaluate("document.querySelector('#toast').textContent")
            if how != "default on":
                await a.go("#home")  # the switch is off limits until the first change is saved
                await a.go("#me")
                await a.click("[data-act='toggle-anon-default']")
            go.set()
            for _ in range(40):
                if any("so we took it down" in x for x in SAID):
                    break
                await a.page.wait_for_timeout(250)
            await a.ctx.unroute("**/*:commit*", hold)
            left = await up(text)
            check("mid-send, %s: told, and the named post is taken down" % how, not left and "We will take it down" in told and any("so we took it down" in x for x in SAID), (left, told, SAID))
            await default("false")
            await a.go("#ask")
            await a.page.fill("#ask-title", "")
            await a.page.fill("#ask-body", "")
        await default(dflt)
    await part("named id", named_id)

    async def expired():
        """The session ends by itself: her words wait for her, and only for her."""
        for who, back in (("herself", e.ASHA), ("the next mom", e.CHITRA)):
            await reopen(a)
            await a.go("#ask")
            await a.page.fill("#ask-title", "Waiting words")
            await a.page.evaluate("() => Backend.signOut()")
            await a.page.locator("#google-signin").wait_for()
            await a.page.evaluate("location.hash = '#ask'")
            await a.page.wait_for_timeout(300)
            seen = "Waiting words" in await a.page.content()
            await a.page.evaluate("(g) => { localStorage['mine'] = localStorage['test.google']; localStorage['test.google'] = g || localStorage['test.google']; }", e.Phone.google(back) if back == e.CHITRA else None)
            await a.click("#google-signin")
            await a.says("NeemChitra" if back == e.CHITRA else "MangoAsha")
            await a.go("#ask")
            got = [await a.page.input_value("#ask-title"), "Waiting words" in await a.page.evaluate("localStorage['aangan.demo.v1']")]
            check("session expired, then %s signs in" % who, not seen and got == (["Waiting words", True] if back == e.ASHA else ["", False]), (seen, got))
        await signout(a)
        await a.page.evaluate("localStorage['test.google'] = localStorage['mine']")
        await a.click("#google-signin")
        await a.says("MangoAsha")
    await part("expired", expired)

    async def full_phone():
        await a.go("#ask")
        await a.page.fill("#ask-title", "Phone is full")
        got = await a.page.evaluate("""() => {
          const set = Storage.prototype.setItem;
          Storage.prototype.setItem = function (k, v) { if (v.includes('data:image/')) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); };
          const s = JSON.parse(localStorage['aangan.demo.v1']);
          window.__set = set; return !!s.drafts.ask; }""")
        png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        import base64
        await a.page.locator("input[type=file]").first.set_input_files({"name": "p.png", "mimeType": "image/png", "buffer": base64.b64decode(png.split(",")[1])})
        await a.page.wait_for_timeout(500)
        shown = await a.page.locator("#screen img[src^='data:image/']").count()
        await a.page.fill("#ask-body", "Words after the photo")
        kept = await a.page.evaluate("JSON.parse(localStorage['aangan.demo.v1']).drafts.ask")
        check("full phone: a photo that doesn't fit doesn't cost her the words", got and shown and kept["body"] == "Words after the photo" and not kept["photo"], (got, shown, kept))
        await a.page.evaluate("() => { Storage.prototype.setItem = window.__set; }")
        await a.page.fill("#ask-title", "")
        await a.page.fill("#ask-body", "")
        await reopen(a)
        await a.go("#ask")
        await a.page.fill("#ask-title", "")
    await part("full phone", full_phone)

    async def stale_sheet():
        before = await a.page.evaluate("JSON.parse(localStorage['aangan.demo.v1']).blocked")
        await a.go("#home")
        await a.click("#post-%s [data-act='post-menu']" % p["hidden"])
        await a.click("[data-act='block']")
        await a.go("#me")
        await a.click("[data-act='blocked-list']")
        await a.page.evaluate("document.querySelector(\"[data-act='unblock']\").setAttribute('data-who', 'GoneAlready')")
        await a.click("[data-act='unblock']")
        now = await a.page.evaluate("JSON.parse(localStorage['aangan.demo.v1']).blocked")
        check("a stale line in the Blocked list unblocks nobody else", now == before + ["NeemChitra"], (before, now))
        await a.click("[data-act='blocked-list']")
        await a.click("[data-act='unblock']")
    await part("stale sheet", stale_sheet)

    async def moderator():
        await e.rest(write, "owner", "moderators/" + e.BELA, {"ok": True}, ())
        await signout(b)
        await b.click("#google-signin")
        await b.says("TulipBela")
        await b.page.locator("#post-" + p["mine"]).wait_for()
        await b.page.wait_for_timeout(700)
        got = await menu(b, "#post-%s [data-act='post-menu']" % p["mine"])
        check("a moderator signed out and in again: her own anonymous post is hers", "Remove your post" in got and "Report" not in got, got)
    await part("moderator", moderator)

    async def reply_draft():
        await a.go("#q/" + p["saved"])
        await a.page.locator("#reply-text").wait_for()
        await a.ctx.set_offline(True)
        await a.page.fill("#reply-text", "Reply with no signal")
        await a.click("#reply-send")
        await a.page.wait_for_timeout(500)
        await reopen(a)
        await a.go("#q/" + p["hidden"])
        await a.page.locator("#reply-text").wait_for()
        other = await a.page.input_value("#reply-text")
        await a.go("#q/" + p["saved"])
        await a.page.wait_for_function("(id) => document.querySelector('#post-' + id) && document.querySelector('#reply-text')", arg=p["saved"])
        got = await a.page.input_value("#reply-text")
        check("an unsent reply is back under its own post only", got == "Reply with no signal" and not other, (got, other))
        n0 = (await e.fields("posts/" + p["saved"]))["replyCount"]
        await a.page.fill("#reply-text", "Reply with no signal")
        await a.click("#reply-send")
        await a.has(".answers", "Reply with no signal")
        await a.page.wait_for_function("!document.querySelector('#reply-text').value")
        r = (await e.rest(c.query, "owner", "replies", parent="/posts/" + p["saved"]))[1]
        n1 = (await e.fields("posts/" + p["saved"]))["replyCount"]
        check("the reply is sent once and counted once", r.count("Reply with no signal") == 1 and int(n1) == int(n0) + 1, (n0, n1))

        async def count(m):
            await m.go("#home")
            await m.page.locator("#post-" + p["saved"]).wait_for()
            await m.page.wait_for_timeout(400)
            return int(await m.text("#post-%s .replies-count" % p["saved"]))
        before = await asyncio.gather(count(a), count(t))
        await a.go("#q/" + p["saved"])
        await a.page.locator(".answers article", has_text="Reply with no signal").locator("[data-act='answer-menu']").click()
        await a.click("#answer-delete")
        await a.toast("Reply deleted")
        after = await asyncio.gather(count(a), count(t))
        check("the feed's reply count leaves out the deleted reply, for both moms", after == [x - 1 for x in before], (before, after))
    await part("reply draft and count", reply_draft)

    async def meetup():
        await a.go("#home")
        await a.go("#meetups")
        await a.click("#host-meetup-btn")
        want = {"meet-title": "Half written", "meet-date": (datetime.now() + timedelta(days=3)).strftime("%Y-%m-%d"), "meet-time": "17:30", "meet-place": "Rose Garden", "meet-desc": "Bring water"}
        for k, v in want.items():
            await a.page.fill("#" + k, v)
        await a.page.go_back()
        await a.page.wait_for_function("document.querySelector('#sheet').hidden")
        await a.go("#meetups")
        await a.click("#host-meetup-btn")
        got = {k: await a.page.input_value("#" + k) for k in want}
        check("Back while filling in a meetup keeps what she typed", got == want, got)
        await a.click("#meet-save")
        await a.toast("meetup is live")
        await a.click("#host-meetup-btn")
        check("... and the form is empty again once it is published", not await a.page.input_value("#meet-title"))
        await a.click("#sheet [data-act='sheet-close']")
    await part("meetup", meetup)

    async def leaving():
        await a.go("#ask")
        await a.page.fill("#ask-title", "Unsent private question")
        await signout(a)
        kept = await a.page.evaluate("JSON.stringify(Object.entries(localStorage))")
        await a.click("#google-signin")
        await a.says("MangoAsha")
        await a.go("#ask")
        check("signing out clears her drafts", "Unsent private" not in kept and not await a.page.input_value("#ask-title"))
        await a.go("#home")
        # No signal to her account: she is asked before the lists are lost.
        said = []
        a.page.on("dialog", lambda d: said.append(d.message))
        await a.ctx.route("**/*:commit*", lambda r: r.abort())
        await a.click("#post-%s [data-act='toggle-save']" % p["saved"])
        await a.go("#me")
        await a.click("#sign-out")
        await a.page.locator("#google-signin").wait_for(timeout=15000)
        check("signing out with a list not yet saved asks first", any("couldn't save who you blocked" in x for x in said), said)
    await part("signing out", leaving)


async def run(live, folder):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        try:
            await story(browser, live, folder)
        finally:
            await browser.close()


def main():
    java, jar = e.tools()
    # As if these rules had gone live on 1 December 2026: replies made now are "after".
    text = open(e.APP + "/firestore.rules").read()
    assert text.count("timestamp.date(2027, 1, 1)") == 1
    with open(RULES, "w") as f:
        f.write(text.replace("timestamp.date(2027, 1, 1)", "timestamp.date(2026, 12, 1)"))
    for name in ("firebase-app.js", "firebase-firestore.js"):
        with urllib.request.urlopen(e.SDK + name, timeout=8) as r:
            e.sdk[name] = r.read()
    emu = subprocess.Popen([java, "-jar", jar, "--host=127.0.0.1", "--port=%d" % em.PORT, "--rules=" + RULES],
                           stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
    try:
        for _ in range(120):
            try:
                urllib.request.urlopen("http://127.0.0.1:%d/" % em.PORT, timeout=1)
                break
            except OSError:
                time.sleep(0.1)
        rules()
        with tempfile.TemporaryDirectory() as folder:
            live = os.path.join(folder, "live")
            tar = subprocess.run(["git", "-C", e.APP, "archive", e.LIVE], capture_output=True, check=True).stdout
            tarfile.open(fileobj=io.BytesIO(tar)).extractall(live)
            asyncio.run(asyncio.wait_for(run(live, folder), 900))
    except Exception as x:
        check("the story ran to the end", False, repr(x) + " ".join(traceback.format_tb(x.__traceback__)[-4:]))
    finally:
        emu.terminate()
        emu.wait()
    if "--console" in sys.argv:
        print(*e.console, sep="\n")
    odd = [x for x in e.console if "page error" in x[2]]
    check("no page errors", not odd, odd)
    calls = [u for u in e.live_calls if "cleardot.gif" not in u]  # the SDK asking "am I online?", also blocked
    check("live Firebase was never contacted", not calls, calls)
    print(json.dumps({"passed": sum(em.results), "failed": len(em.results) - sum(em.results)}))
    return 0 if all(em.results) else 1


if __name__ == "__main__":
    sys.exit(main())
