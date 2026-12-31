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

    # What becomes of a try whose answer never came, or came late. Nothing may ever be deleted
    # except by her own tap; she is told what is up and whether it has her name.
    where = {}

    class Form:
        """The post form, or the reply box under one post."""
        def __init__(self, kind):
            self.kind, self.post = kind, kind == "post"
            self.box, self.send, self.anon = ("#ask-body", "#ask-post", "ask-anon") if self.post else ("#reply-text", "#reply-send", "reply-anon")
            self.path = "#ask" if self.post else "#q/" + where["pid"]

        async def up(self, text):
            r = await e.rest(c.query, "owner", "posts" if self.post else "replies", "body", v=text, **({} if self.post else {"parent": "/posts/" + where["pid"]}))
            return [(d["document"]["name"].split("/")[-1], "uid" in d["document"]["fields"]) for d in json.loads(r[1]) if "document" in d]

        async def go(self, page=None):
            page = page or a.page
            await page.evaluate("(h) => { location.hash = h; }", self.path)
            await page.locator(self.box).wait_for()

        async def anonymous(self, on, page=None):
            sw = (page or a.page).locator("[data-act='%s']" % self.anon)
            if await sw.get_attribute("aria-checked") != on and await sw.is_enabled():
                await sw.click()

        async def write(self, text, anon="false", page=None):
            page = page or a.page
            if self.post:
                await page.fill("#ask-title", "Title of " + text)
            await page.fill(self.box, text)
            await self.anonymous(anon, page)

        async def tap(self, page=None, wait=True):
            """Tap Send. A redraw between finger down and up can swallow a tap, as for her: tap again."""
            page = page or a.page
            look = "(b) => { const x = document.querySelector(b); return JSON.stringify([location.hash, x && x.matches(':disabled'), !!document.querySelector('#ask-post:disabled, #reply-send:disabled'), x && x.value, document.querySelector('#toast').textContent, !!document.querySelector('#went-out')]); }"
            await page.evaluate("() => { document.querySelector('#toast').textContent = ''; }")
            was = await page.evaluate(look, self.box)
            for n in range(2):
                await page.locator(self.send).first.click()
                for _ in range(15):
                    if await page.evaluate(look, self.box) != was:
                        break
                    await page.wait_for_timeout(100)
                else:
                    print("NOTE tap %d on Send did nothing (%s): %s" % (n + 1, self.kind, was))
                    continue
                break
            if wait:
                await page.wait_for_function("(b) => { const x = document.querySelector(b); return !x || !x.matches(':disabled'); }", arg=self.box, timeout=35000)

        async def draft(self):
            return [await a.page.input_value(self.box), await a.page.get_attribute("[data-act='%s']" % self.anon, "aria-checked")]

        async def lost(self, text, anon="false", online=True):
            """It lands, the phone never hears back, and the app says Not sent."""
            hits = []

            async def lose(r):
                hits.append(r.request)
                if len(hits) == 1:
                    await r.fetch()
                    await a.ctx.set_offline(True)
                await r.abort()
            await reopen(a)
            await self.go()
            await a.page.wait_for_timeout(800)  # past the start-up, which listens again and redraws the box
            await self.write(text, anon)
            await a.page.wait_for_timeout(300)
            await a.page.evaluate("() => { Backend._unsubPosts(); Backend._unsubReplies && Backend._unsubReplies(); }")
            await a.ctx.route("**/*:commit*", lose)
            await self.tap(wait=False)
            await self.not_sent()
            await a.ctx.unroute("**/*:commit*", lose)
            if online:
                await a.ctx.set_offline(False)
            return hits[0]

        async def not_sent(self):
            try:
                await a.page.wait_for_function("document.querySelector('#toast').textContent.includes('Not sent.')", timeout=45000)
            except Exception:
                raise AssertionError("never said Not sent, but: " + await a.page.evaluate("[location.hash, document.querySelector('#toast').textContent, (document.querySelector('#went-out') || {}).innerText].join(' | ')"))
            await a.page.evaluate("() => { document.querySelector('#toast').textContent = ''; }")

        async def held(self, text, anon="false", lands=True):
            """The first try hangs (lands: the server has it already). Returns what lets it go."""
            go, hits = asyncio.Event(), []

            async def hold(r):
                hits.append(1)
                try:
                    if len(hits) > 1:
                        return await r.continue_()
                    got = await r.fetch() if lands else None
                    await go.wait()
                    await (r.fulfill(response=got) if lands else r.continue_())
                except Exception:
                    pass
            await reopen(a)
            await self.go()
            await a.page.wait_for_timeout(800)  # past the start-up, as in lost()
            await self.write(text, anon)
            await a.ctx.route("**/*:commit*", hold)
            await self.tap(wait=False)
            await a.page.wait_for_timeout(700)

            async def release():
                go.set()
                await a.page.wait_for_timeout(600)
                await a.ctx.unroute("**/*:commit*", hold)
            return release

    async def told(*words, page=None):
        try:
            await (page or a.page).wait_for_function("(w) => { const n = document.querySelector('#went-out'); return n && w.every((x) => n.innerText.includes(x)); }", arg=list(words), timeout=12000)
            return True
        except Exception:
            return False

    async def refuse(r):
        await r.abort()

    async def choose(act):
        await a.click("#went-out [data-act='%s']" % act)
        await a.page.wait_for_function("!document.querySelector('#went-out')")

    async def default(on):
        """Set "anonymous by default"; wait until her account has it."""
        await a.go("#home")
        await a.go("#me")
        sw = a.page.locator("[data-act='toggle-anon-default']")
        if await sw.get_attribute("aria-checked") != on:
            await sw.click()
            for _ in range(30):
                if str((await e.fields("profiles/" + e.ASHA)).get("anonByDefault")).lower() == on:
                    break
                await a.page.wait_for_timeout(200)
        await a.page.wait_for_timeout(800)

    async def locked(f):
        text = f.kind + " while sending"
        release = await f.held(text, lands=False)
        ctl = [f.box, "[data-act='%s']" % f.anon, f.send] + (["#ask-title", "[data-act='ask-circle']", "#ask-photo-btn", "[data-act='ask-intent']"] if f.post else [])
        on = [x for x in ctl if await a.page.locator(x).first.is_enabled()]
        check(f.kind + ", sending: words, circle, photo, anonymous switch and Send are locked", not on, on)
        await a.go("#me")
        await f.go()
        check(f.kind + ", sending: still locked after leaving the screen and coming back", not await a.page.is_enabled(f.box))
        await release()
        await a.page.wait_for_timeout(900)
        got = await f.up(text)
        await f.go()
        check(f.kind + ", sent: once, with her name; the form is empty and open again", len(got) == 1 and got[0][1] and await a.page.is_enabled(f.box) and not await a.page.input_value(f.box), got)

    async def deadline(f):
        text = f.kind + " past the deadline"
        for changed in (False, True):
            body = text + (" changed" if changed else "")
            release, t0 = await f.held(body, lands=False), time.time()
            await f.not_sent()
            took = time.time() - t0
            check("%s, no answer for %.0f s: she is told, and the form is open with her words" % (f.kind, took), took < 34 and await f.draft() == [body, "false"] and await a.page.is_enabled(f.send), await f.draft())
            if changed:
                await f.write(body + " by her", "true")
            await release()
            if changed:
                check(f.kind + " lands after the deadline, draft changed: she is told it has her name, her draft is kept", await told("with your name on it", "Delete it", "Keep it") and await f.draft() == [body + " by her", "true"], await f.draft())
                await choose("out-delete")
                check(f.kind + ": ... Delete it takes down that one only", not await f.up(body) and await f.draft() == [body + " by her", "true"])
                await f.tap()
                await a.page.wait_for_timeout(1200)
                check(f.kind + ": ... and her changed one goes out anonymously, once", [x[1] for x in await f.up(body + " by her")] == [False], await f.up(body + " by her"))
            else:
                await a.page.wait_for_timeout(1200)
                await f.go()
                check(f.kind + " lands after the deadline, draft unchanged: it counts as sent", len(await f.up(body)) == 1 and not await a.page.input_value(f.box) and not await a.page.locator("#went-out").count())

    async def anon_kept(f):
        """Fault 1: her anonymous try is up; a later named one fails; she goes back to anonymous."""
        text = f.kind + " fault 1"
        await f.lost(text, "true", online=False)
        await f.anonymous("false")
        await f.tap()
        await f.not_sent()
        await f.anonymous("true")
        await a.ctx.set_offline(False)
        for _ in range(24):
            if SAID or not await a.page.input_value(f.box):
                break
            await a.page.wait_for_timeout(500)
        got = await f.up(text)
        check(f.kind + ", fault 1: her anonymous one stays up, counts as sent, and nothing says it had her name", [x[1] for x in got] == [False] and not any("your name" in x for x in SAID) and not await a.page.input_value(f.box) and not await a.page.locator("#went-out").count(), (got, SAID))

    async def deleted_meanwhile(f):
        """Fault 2: it is up while still sending, and she deletes it by hand."""
        text = f.kind + " fault 2"
        await reopen(a)
        await f.go()
        await f.write(text)
        # Held above the SDK: while a commit itself hangs, the SDK shows her nothing new.
        await a.page.evaluate("(k) => { const real = Backend[k]; Backend[k] = (...x) => { Backend[k] = real; return real(...x).then((r) => new Promise((ok) => { window.__answer = () => ok(r); })); }; }", "addPost" if f.post else "addReply")
        await f.tap(wait=False)
        await a.page.wait_for_function("!!window.__answer")
        await f.anonymous("true")  # d3b6949 let her
        got = await f.up(text)
        await a.go("#home" if f.post else f.path)
        await a.click("#%s-%s [data-act='%s-menu']" % ("post" if f.post else "answer", got[0][0], "post" if f.post else "answer"))
        await a.click("#sheet [data-act='post-delete']" if f.post else "#answer-delete")
        await a.toast("deleted")
        await a.page.evaluate("window.__answer()")
        await a.page.wait_for_timeout(500)
        await f.go()
        noted = await a.page.evaluate("[localStorage['momsakhi.tries.v1'], localStorage['aangan.demo.v1']].join()")
        await f.write(text + " again", "true")
        await f.tap()
        await a.page.wait_for_timeout(1500)
        again = await f.up(text + " again")
        check(f.kind + ", fault 2: deleted by hand mid-send, it stays deleted, no empty id is kept, and her next one goes out anonymously", not await f.up(text) and '{"id":null' not in noted and [x[1] for x in again] == [False], (again, noted[:300]))
        await reopen(a)
        await signout(a)
        await a.click("#google-signin")
        await a.says("MangoAsha")
        check(f.kind + ", fault 2: ... and signing out works", True)

    async def always_told(f):
        """Fault 3: a named one is up, she wants it anonymous, and deleting keeps failing."""
        text = f.kind + " fault 3"
        await f.lost(text, online=False)
        await f.write(text + " mine", "true")
        await a.ctx.route("**/*:commit*", refuse)
        await reopen(a)  # and she never opens that post or form
        check(f.kind + ", fault 3: opening the app is enough to be told it is up with her name", await told("with your name on it", text, "Delete it", "Keep it"), SAID)
        await a.click("#went-out [data-act='out-delete']")
        try:
            await a.page.wait_for_function("(document.querySelector('.went-out-failed') || {}).innerText", timeout=33000)
        except Exception:
            pass
        check(f.kind + ", fault 3: a delete that fails says so and the notice stays", await told("couldn't delete it", "still up") and len(await f.up(text)) == 1)
        await reopen(a)
        check(f.kind + ", fault 3: ... also after opening the app again", await told("with your name on it"))
        await a.ctx.unroute("**/*:commit*", refuse)
        await f.go()
        await f.tap()
        await a.toast("First choose what to do")
        check(f.kind + ", fault 3: nothing more goes out before she has chosen", not await f.up(text + " mine"))
        await choose("out-delete")
        await a.page.wait_for_timeout(300)
        check(f.kind + ", fault 3: her tap deletes it, and her draft is still there", not await f.up(text) and await f.draft() == [text + " mine", "true"], await f.draft())
        await f.tap()
        await a.page.wait_for_timeout(1200)
        check(f.kind + ", fault 3: ... and goes out anonymously", [x[1] for x in await f.up(text + " mine")] == [False])

    async def default_changed(f):
        """Fault 4: "anonymous by default" turned on after a failed try, and during one."""
        text = "post fault 4"
        await f.lost(text)
        await a.page.wait_for_timeout(800)
        await default("true")
        await a.page.wait_for_timeout(1500)
        check("post, fault 4: turning on anonymous by default leaves her earlier post up", len(await f.up(text)) == 1, SAID)
        await default("false")
        release = await f.held(text + " mid-send")
        await default("true")
        await release()
        await a.page.wait_for_timeout(1200)
        got = await f.up(text + " mid-send")
        check("post, fault 4: ... also while it is being sent", len(got) == 1 and got[0][1] and not any("took it down" in x for x in SAID), (got, SAID))
        await default("false")
        await f.lost(text + " choice", online=False)
        await a.go("#me")
        await a.click("[data-act='toggle-anon-default']")
        await f.go()
        check("post, fault 4: ... and a draft already tried keeps her own choice", await f.draft() == [text + " choice", "false"], await f.draft())
        await a.ctx.set_offline(False)
        await reopen(a)
        await default("true")
        await default("false")

    async def unrelated(f):
        """Fault 5: box emptied, something else written; and the same draft in a second tab."""
        text = f.kind + " fault 5"
        await f.lost(text)
        if f.post:
            await a.page.fill("#ask-title", "")
        await a.page.fill(f.box, "")
        await f.write(text + " something else", "true")
        await f.tap()
        seen = await told("with your name on it", text)
        await a.page.wait_for_timeout(800)
        check(f.kind + ", fault 5: something unrelated deletes nothing; she is asked about the earlier one", seen and len(await f.up(text)) == 1 and not any("took it down" in x for x in SAID), SAID)
        await choose("out-keep")
        await f.tap()
        await a.page.wait_for_timeout(1200)
        check(f.kind + ", fault 5: Keep it keeps it, and the other goes out anonymously under its own id", [x[1] for x in await f.up(text)] == [True] and [x[1] for x in await f.up(text + " something else")] == [False])
        await reopen(a)
        await a.page.wait_for_timeout(700)
        check(f.kind + ", fault 5: ... and she is not asked again", not await a.page.locator("#went-out").count())

    async def two_tabs(f):
        text = f.kind + " fault 5 in two tabs"
        await reopen(a)
        two = await a.ctx.new_page()
        two.on("dialog", lambda d: asyncio.ensure_future(d.accept()))
        await two.goto(a.base + "/index.html?emu=1#home")
        await two.wait_for_function(READY)
        await f.go(two)
        await two.evaluate("() => { Backend._unsubPosts(); Backend._unsubReplies && Backend._unsubReplies(); }")
        await f.lost(text)
        await a.page.evaluate("() => 0")
        await f.anonymous("true", two)  # first: the same words with her name would count as sent
        await f.write(text, "true", two)
        await f.tap(two)
        seen = await told("with your name on it", page=two)
        check(f.kind + ", fault 5: a second tab does not send its anonymous copy past the named one", seen and [x[1] for x in await f.up(text)] == [True], await f.up(text))
        if seen:
            await two.click("#went-out [data-act='out-delete']")
            await two.wait_for_function("!document.querySelector('#went-out')")
        await two.close()

    async def comes_back(f):
        """Signed out in between; deleted by hand and then landed again by Firestore's own retry."""
        text = f.kind + " comes back"
        first = await f.lost(text, online=False)
        await f.write(text + " changed", "true")
        await a.ctx.set_offline(False)
        await signout(a)
        left = await a.page.evaluate("([w, u]) => JSON.stringify(Object.entries(localStorage)).includes(w) || localStorage['momsakhi.tries.v1'].includes(u)", [text, e.ASHA])
        await a.click("#google-signin")
        await a.says("MangoAsha")
        check(f.kind + ", signed out and in: she is told it went out with her name, and neither words nor account stayed on the phone", await told("with your name on it", text) and not left, (left, SAID))
        old = (await f.up(text))[0][0]
        await a.go("#home" if f.post else f.path)
        await a.click("#%s-%s [data-act='%s-menu']" % ("post" if f.post else "answer", old, "post" if f.post else "answer"))
        await a.click("#sheet [data-act='post-delete']" if f.post else "#answer-delete")
        await a.toast("deleted")
        check(f.kind + ", deleted by hand: the notice goes too", not await a.page.locator("#went-out").count() and not await f.up(text))
        code = await a.page.evaluate("async ([u, b, h]) => (await fetch(u, { method: 'POST', body: b, headers: h })).status", [first.url, first.post_data, {k: v for k, v in first.headers.items() if k in ("authorization", "content-type")}])
        back = await f.up(text)
        await a.go("#me")
        await a.page.evaluate("() => { window.dispatchEvent(new Event('focus')); }")
        check(f.kind + ", landed again after that: she is told again", code == 200 and len(back) == 1 and await told("with your name on it"), (code, back))
        await choose("out-delete")
        check(f.kind + ": ... and can delete it again", not await f.up(text))

    async def left_behind(*ids):
        """Which of these words, or her account's id or hash, this phone still holds. The saved feed is
        left out: it is the same public list on every phone; so is the stand-in Google window's own note."""
        return await a.page.evaluate("""async ([ids, uid]) => {
            let all = JSON.stringify(Object.entries(localStorage).filter((x) => !['momsakhi.feed.v1', 'mine', 'test.google'].includes(x[0])).concat(Object.entries(sessionStorage)));
            const done = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
            for (const { name } of await indexedDB.databases()) {
                const db = await done(indexedDB.open(name));
                for (const s of db.objectStoreNames) {
                    const o = db.transaction(s).objectStore(s);
                    all += JSON.stringify(await Promise.all([done(o.getAllKeys()), done(o.getAll())]));
                }
                db.close();
            }
            let h = 0;
            for (const c of uid) h = (h * 31 + c.charCodeAt(0)) | 0;
            return ids.concat(uid, uid.length + ':' + h).filter((x) => all.includes(x));
        }""", [list(ids), e.ASHA])

    async def anon_forgotten(f):
        """An anonymous try with no answer: once she is signed out, nothing here says it was hers."""
        async def back_in():
            await a.ctx.set_offline(False)
            await a.click("#google-signin")
            await a.says("MangoAsha")

        async def expire():
            await a.page.evaluate("() => Backend.signOut()")
            await a.page.locator("#google-signin").wait_for()

        async def next_mom():
            await a.page.evaluate("(g) => { localStorage['mine'] = localStorage['test.google']; localStorage['test.google'] = g; }", e.Phone.google(e.CHITRA))
            await a.page.evaluate("() => { Backend.signInWithGoogle(); }")
            await a.page.wait_for_function("(u) => Backend.user && Backend.user.uid === u", arg=e.CHITRA)

        for how, leave in (("she signs out", lambda: signout(a)), ("the session ends by itself", expire), ("a second mom signs in over her", next_mom)):
            await a.page.evaluate("localStorage.removeItem('momsakhi.tries.v1')")  # named ones from other parts stay, by design
            sure = "%s, sent, %s" % (f.kind, how)
            await reopen(a)
            await f.go()
            await a.page.wait_for_timeout(800)
            await f.write(sure, "true")
            await f.tap()
            await a.page.wait_for_timeout(1000)
            text = "%s, unanswered, %s" % (f.kind, how)
            await f.lost(text, "true", online=False)
            up = await f.up(text) + await f.up(sure)
            before = await left_behind(*[x[0] for x in up])
            await leave()
            await a.page.wait_for_timeout(500)
            left = await left_behind(*[x[0] for x in up])
            stays = [e.ASHA] if leave is expire else []  # her unsent words wait under her account id
            check("anonymous %s sent, another's answer lost, %s: no post id or account hash is left%s" % (f.kind, how, "" if stays else ", nor her account id"),
                  [x[1] for x in up] == [False, False] and len(before) == 4 and left == stays, (up, before, left))
            if leave is next_mom:
                await a.ctx.set_offline(False)
                await signout(a)
                await a.page.evaluate("localStorage['test.google'] = localStorage['mine']")
            await back_in()

        text = f.kind + " lands after she left"
        release = await f.held(text, "true", lands=False)
        await signout(a)
        early = await left_behind()
        await release()
        for _ in range(30):
            up = await f.up(text)
            if up:
                break
            await a.page.wait_for_timeout(200)
        await a.page.wait_for_timeout(1000)
        left = await left_behind(*[x[0] for x in up])
        check("anonymous %s, signed out while it was going out, lands late: no post id or account hash is left" % f.kind, len(up) == 1 and not up[0][1] and not early and not left, (up, early, left))

        await a.page.evaluate("""() => { const t = (id, anon, days) => ({ id, pid: null, anon, who: 'x', at: Date.now() - days * 864e5 });
            localStorage['momsakhi.tries.v1'] = JSON.stringify([t('old-anon', true, 8), Object.assign(t('old-sure', false, 8), { ok: true }), t('old-named', false, 8), t('new-named', false, 6)]); }""")
        await a.page.reload()
        await a.page.locator("#google-signin").wait_for()
        kept = await a.page.evaluate("JSON.parse(localStorage['momsakhi.tries.v1']).map((t) => t.id)")
        check("opened signed out: old tries are gone, except a named one nobody has looked up", kept == ["old-named", "new-named"], kept)
        await a.page.evaluate("localStorage.removeItem('momsakhi.tries.v1')")
        await back_in()

        text = f.kind + " named, back after 8 days"
        await f.lost(text, online=False)
        await f.write(text + " changed", "true")  # the same words would count as sent before she leaves
        await a.ctx.set_offline(False)
        await signout(a)
        await a.page.evaluate("() => { const k = 'momsakhi.tries.v1'; localStorage[k] = JSON.stringify(JSON.parse(localStorage[k]).map((t) => Object.assign(t, { at: t.at - 8 * 864e5 }))); }")
        await a.page.reload()
        await back_in()
        check("named %s arrived, answer lost, she is back after 8 days: she is told it has her name" % f.kind, await told("with your name on it", text) and len(await f.up(text)) == 1, await f.up(text))
        if await a.page.locator("#went-out").count():
            await choose("out-delete")

        words = f.kind + " held in a second tab"
        await a.page.evaluate("localStorage.removeItem('momsakhi.tries.v1')")  # the named one she just deleted stays, by design
        await reopen(a)
        await f.go()
        await a.page.wait_for_timeout(800)
        await f.write(words, "true")
        two = await a.ctx.new_page()
        await two.goto(a.base + "/index.html?emu=1#home")
        await two.wait_for_function(READY)
        before = await left_behind(words)
        await signout(a)
        await two.evaluate("() => { Backend.signOut(); }")  # Firebase tells every tab; the stand-in tells only its own
        await two.locator("#google-signin").wait_for()
        await two.wait_for_timeout(1000)
        left = await left_behind(words)
        check("%s: signed out in one tab, the other holds her draft: it writes nothing of hers back" % f.kind, words in before and e.ASHA in before and not left, (before, left))
        await two.close()
        await back_in()

    if "--only" not in sys.argv or any(x in sys.argv[-1] for x in ("anon forgotten", "sending", "deadline", "fault", "comes back")):
        where["pid"] = await a.ask("One for tries", "x", False)
    for kind in ("post", "reply"):
        if where:
            form = Form(kind)
            for name, fn in (("sending", locked), ("deadline", deadline), ("fault 1", anon_kept), ("fault 2", deleted_meanwhile), ("fault 3", always_told),
                             ("fault 4", default_changed), ("fault 5", unrelated), ("fault 5 tabs", two_tabs), ("comes back", comes_back), ("anon forgotten", anon_forgotten)):
                if name != "fault 4" or form.post:
                    await part(name, lambda: fn(form))
                    await a.ctx.unroute_all()
                    await a.ctx.route("**/*", a.route)
                    await a.ctx.set_offline(False)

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
    assert text.count("timestamp.date(2027, 1, 2)") == 1
    with open(RULES, "w") as f:
        f.write(text.replace("timestamp.date(2027, 1, 2)", "timestamp.date(2026, 12, 1)"))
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
